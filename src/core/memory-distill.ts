/**
 * L1 蒸馏器：压缩发生时，把"即将离开视野"的原文压成原子记忆。
 *
 * ============================================================================
 * 为什么挂在这里：压缩 = 信息离开视野的那一刻
 * ============================================================================
 *
 * `session.ts` 的压缩做的是：追加一条 `compaction/summary` + 用 `op:"replace"`
 * 遮蔽一段 surface 区域。**原文永远留在日志里**，但模型从此看不到了。
 *
 * 这就是蒸馏 L1 的天然触发点：把"损失"变成"沉淀"。
 *
 *   原文被遮蔽  →  蒸馏出几条原子事实（带 sourceSeqs 指回被遮蔽的位置）
 *               →  以后靠 memory_search 找回，需要时 memory_trace 回到原文
 *
 * 这也回答了"为什么压缩解决不了超长运转"：压缩只是把东西藏起来，
 * 只有"藏起来 + 有个地方能找回来"才算真的解决。
 *
 * ============================================================================
 * 分批蒸馏（P1 压缩修复：不再丢中间）
 * ============================================================================
 *
 * 旧实现把整段原文拍平后，只保头 40% + 尾 60% 拼成一份 24k 文本喂给模型，
 * 一次压缩最多 8 条事实 —— 长历史的中段（往往正是任务中段的决策）直接被丢掉。
 *
 * 现在：按行/句子边界把原文切成多个 ≤24k 的块，**逐块**调用蒸馏模型：
 *   - 每块仍然最多 8 条事实（`DISTILL_MAX_ITEMS`）；
 *   - 块间按归一化文本去重；
 *   - 单次压缩总事实数有上限（默认 64，`HARNESS_DISTILL_MAX_ITEMS_TOTAL` 可覆盖），
 *     该上限按"剩余块数"公平分摊，保证尾部的块也有配额、不会让前面的块把预算吃光；
 *   - 超长历史先按块数上限（默认 16 块，`HARNESS_DISTILL_MAX_CHUNKS` 可覆盖）在
 *     头/中/尾之间**均匀抽样**，避免一次压缩放大成上百次模型调用；
 *   - 单块失败不影响其它块（只记 warning），只有**全部块失败**才返回 error；
 *   - L2 合成在所有块写完后**只跑一次**（不是每块跑一次）。
 *
 * ============================================================================
 * 三条纪律
 * ============================================================================
 *
 * 1. **异步、不阻塞主循环**：蒸馏失败绝不能让一轮对话挂掉。所以内部把错误收成
 *    `error/warnings`，**永不 throw**（宿主是 fire-and-forget）。
 * 2. **进候选池，不进正式库**：机器归纳出来的东西不该直接污染检索结果。
 *    人确认过才 `approved`。
 * 3. **有上限**：一次最多提炼 N 条（块内 8 条 / 全局 64 条），否则一次压缩能产出
 *    几十 KB，记忆库很快就变成第二个垃圾场。
 */

import type { Block, Llm, Message } from "../domain/index.ts";
import { appendL1, autoPromoteL1, type AtomicMemory } from "./memory.ts";
import { mergeL1ToL2, type MergeL1Result } from "./memory-l2.ts";

/** 单块蒸馏最多产出几条结论（prompt 与解析都按它封顶）。 */
export const DISTILL_MAX_ITEMS = 12;
/** 单块蒸馏最多产出几个关键词。 */
export const DISTILL_MAX_KEYWORDS = 8;
/** 单块喂给蒸馏模型的原文上限（字符）。超了切块，不再头尾截断。 */
export const DISTILL_INPUT_MAX_CHARS = 24_000;
/** 单次蒸馏的总结论条数默认上限（所有块合计）。 */
export const DISTILL_MAX_ITEMS_TOTAL = 96;
/** 单次蒸馏的总关键词数默认上限（所有块合计）。 */
export const DISTILL_MAX_KEYWORDS_TOTAL = 64;
/** 单次蒸馏最多切几块（防止超长历史把一次压缩放大成几十次模型调用）；0 = 不限。 */
export const DISTILL_MAX_CHUNKS = 16;
/** 提炼版本号：改了 prompt 或切块策略就加一，便于定位"哪一代蒸馏出的记忆有问题"。 */
export const DISTILL_PROMPT_VERSION = "distill-v3";
/** 工具调用参数喂给蒸馏模型时的预览长度（原始参数不整段喂）。 */
export const DISTILL_TOOL_INPUT_PREVIEW_CHARS = 200;
/** 工具结果喂给蒸馏模型时的预览长度（原始结果不整段喂）。 */
export const DISTILL_TOOL_RESULT_PREVIEW_CHARS = 400;
/** 工具结果超过这个长度时只保留预览 + 占位说明（不把大段原文喂给摘要模型）。 */
export const DISTILL_TOOL_RESULT_SKIP_CHARS = 2_000;

export const DISTILL_INSTRUCTION = `你是一个记忆蒸馏器。下面是一段**即将被压缩掉**的对话原文。

你的任务：从中提炼两类**长期有价值**的记忆，不要写成"五六个关键事件的年表"：
1. **关键词**：实体、技术、项目、决策主题、环境/路径/约束的短名（2-12 字）。
2. **关键结论**：一条一事、独立可理解的一句话结论/事实。

## 关键词（keywords）
- 每个关键词给一个短说明（note），解释它在本段里指什么。
- 关键词要能被以后单独搜索到；不要写"这个""那个"这种无信息量的词。
- 每个关键词若属于某个具体客户/项目/研究方向，必须带 client（2-20 字短名）。

## 关键结论（conclusions）
- 一句话，独立可理解，不需要上下文就能看懂。
- 保留：用户明确说出的约束/否定项（逐字保留"不要/不许/必须/只能"）、做出的决定及理由、验证过的结论、关键数字/路径/端口/账号位置、用户纠正过的错误认知。
- 不要提炼：过程（"我们试了三次才成功"）、闲聊、工具调用噪音、模型自己的推测、能从别处轻易推出的事。
- 不要为了凑数把多条结论合并成一条"事件"；宁可少而准。
- 每条结论带上它对应的关键词（keywords 数组）；属于某个 client 时带 client。

## 输出格式
只输出一个 JSON 对象，不要任何解释、不要 markdown 代码块：
{"keywords":[{"term":"关键词","note":"一句话说明","client":"客户名或省略"}],"conclusions":[{"text":"一句话结论","keywords":["关键词"],"tags":["2到4个短标签"],"client":"客户名或省略"}]}

## 硬规则
- 原文没有的，一个字都不要编造。
- 如果原文确实没有值得记的，输出 {"keywords":[],"conclusions":[]}。
- 同一块内若出现约束/否定项/验收标准，至少输出一条对应结论：逐字保留数值、否定词、路径，不许概括改写。`;

export interface DistillOptions {
  /** 被遮蔽区域的原文消息 */
  messages: readonly Message[];
  /** 这些消息对应的日志 seq 区间（用于溯源） */
  sourceSeqs: { session: string; start: number; end: number }[];
  llm: Pick<Llm, "complete">;
  model: string;
  /** 记忆目录 */
  dir?: string;
  /** 当前角色（写进 L1 的 role 字段） */
  role?: string;
  /** 是否在 L1 写完后自动合成/更新 L2 场景记忆（默认 true） */
  autoL2?: boolean;
  /** L2 合成的场景事实阈值（默认 3；已有场景为 max(2, 阈值-1)） */
  l2MinFacts?: number;
  /** 单次蒸馏总结论上限（覆盖 env/常量；主要给测试和特殊装配用） */
  maxItemsTotal?: number;
  /** 单次蒸馏总关键词上限（覆盖 env/常量） */
  maxKeywordsTotal?: number;
  /** 单次蒸馏切块上限（覆盖 env/常量；0 = 不限） */
  maxChunks?: number;
  /** 事件发射器（可选） */
  emit?: (type: string, data: Record<string, unknown>) => void;
}

export interface DistillResult {
  /** 写进候选池的条目（结论） */
  written: AtomicMemory[];
  /** 写进候选池的条目（关键词） */
  keywordsWritten: AtomicMemory[];
  /** 因为重复出现达到阈值、这次被顺带转正进正式库的条目 */
  promoted: AtomicMemory[];
  /** L1 写完后自动合成/更新的 L2 场景记忆 */
  l2?: MergeL1Result;
  /** L2 合成失败原因（不影响 L1 写入） */
  l2Error?: string;
  /** 模型一次都没产出有效条目（正常情况，不是错误） */
  empty: boolean;
  /** 全部块都失败时的错误摘要；有任意一块成功、或模型返回空数组，都不算 error */
  error?: string;
  /** 实际送去蒸馏的块数（抽样后） */
  chunks?: number;
  /** 模型调用成功返回的块数（含返回空数组的块） */
  chunkCalls?: number;
  /** 抛异常/请求失败的块数 */
  failedChunks?: number;
  /** 跨块去重丢弃的重复事实条数 */
  duplicates?: number;
  /** 非致命问题：单块失败、抽样跳块、写盘失败等 */
  warnings?: string[];
}

type EnvLike = Record<string, string | undefined>;

function positiveIntFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

/** 单次蒸馏总事实上限：默认 96，env `HARNESS_DISTILL_MAX_ITEMS_TOTAL` 覆盖。 */
export function distillMaxItemsTotal(env: EnvLike = process.env): number {
  return Math.max(1, positiveIntFromEnv(env.HARNESS_DISTILL_MAX_ITEMS_TOTAL, DISTILL_MAX_ITEMS_TOTAL));
}

/** 单次蒸馏总关键词上限：默认 64，env `HARNESS_DISTILL_MAX_KEYWORDS_TOTAL` 覆盖。 */
export function distillMaxKeywordsTotal(env: EnvLike = process.env): number {
  return Math.max(1, positiveIntFromEnv(env.HARNESS_DISTILL_MAX_KEYWORDS_TOTAL, DISTILL_MAX_KEYWORDS_TOTAL));
}

/** 单次蒸馏切块上限：默认 16，env `HARNESS_DISTILL_MAX_CHUNKS` 覆盖（0 = 不限）。 */
export function distillMaxChunks(env: EnvLike = process.env): number {
  return positiveIntFromEnv(env.HARNESS_DISTILL_MAX_CHUNKS, DISTILL_MAX_CHUNKS);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 事实判重用的归一化：忽略大小写与空白差异。 */
function normalizeFactText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** 一条工具结果拍成一行；大段原文**不喂给摘要模型**，只留预览与占位说明。 */
function toolResultLine(block: Extract<Block, { type: "tool-result" }>): string {
  const content = block.content ?? "";
  if (!content.trim()) return "";
  const oneLine = content.replace(/\s+/g, " ").trim();
  const label = block.isError ? "工具结果（错误）" : "工具结果";
  if (content.length <= DISTILL_TOOL_RESULT_SKIP_CHARS && oneLine.length <= DISTILL_TOOL_RESULT_PREVIEW_CHARS) {
    return `${label}: ${oneLine}`;
  }
  const preview = oneLine.slice(0, DISTILL_TOOL_RESULT_PREVIEW_CHARS);
  return `${label}（原文 ${content.length} 字符，蒸馏不读原文，只取前 ${preview.length} 字符）: ${preview}…`;
}

/**
 * 把消息数组拍成"行"。
 *
 * 换行就是天然的切分点：块边界尽量落在行/段落上，而不是把一句话劈成两半。
 * 角色前缀只加在该消息的第一行（续行保持原样），这样切块后仍能看出是谁说的。
 */
function flattenLines(messages: readonly Message[]): string[] {
  const lines: string[] = [];
  const pushText = (prefix: string, text: string): void => {
    let first = true;
    for (const part of text.split("\n")) {
      const line = part.trim();
      if (!line) continue;
      lines.push(first ? `${prefix}${line}` : line);
      first = false;
    }
  };

  for (const m of messages) {
    const role = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.role;
    for (const block of m.content) {
      if (block.type === "text") {
        pushText(`${role}: `, block.text);
      } else if (block.type === "tool-call") {
        pushText(
          `${role}[调用 ${block.name}]: `,
          JSON.stringify(block.input).slice(0, DISTILL_TOOL_INPUT_PREVIEW_CHARS),
        );
      } else if (block.type === "tool-result") {
        const line = toolResultLine(block);
        if (line) lines.push(line);
      } else if (block.type === "image") {
        // 蒸馏模型看不到图，留一行元数据占位，避免这一块凭空消失
        lines.push(`【图片 ${block.image.mediaType}】`);
      }
    }
  }
  return lines;
}

/** 超长单行按句子边界硬切：先找 。！？；. ! ? ; 等，实在没有才按字数切。 */
function splitLongLine(line: string, maxChars: number): string[] {
  if (line.length <= maxChars) return [line];
  const boundaries = ["\n", "。", "！", "？", "；", ". ", "! ", "? ", "; "];
  const out: string[] = [];
  let rest = line;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = -1;
    for (const mark of boundaries) {
      const at = window.lastIndexOf(mark);
      if (at > cut) cut = at;
    }
    // 边界太靠前（< 一半）就放弃句子边界，避免切出许多细碎块
    cut = cut >= Math.floor(maxChars * 0.5) ? cut + 1 : maxChars;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/** 把待蒸馏消息切成多个 ≤maxChars 的块；空块不产出。 */
function chunkMessages(messages: readonly Message[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current.trim()) chunks.push(current);
    current = "";
  };

  for (const rawLine of flattenLines(messages)) {
    for (const line of splitLongLine(rawLine, maxChars)) {
      if (!line.trim()) continue;
      if (!current) {
        current = line;
        continue;
      }
      if (current.length + 1 + line.length <= maxChars) current += `\n${line}`;
      else {
        flush();
        current = line;
      }
    }
  }
  flush();
  return chunks;
}

/** 块数超上限时，在头/中/尾之间均匀抽样（首块与尾块必然保留）。 */
function sampleChunks(chunks: readonly string[], maxChunks: number): { selected: string[]; dropped: number } {
  if (maxChunks <= 0 || chunks.length <= maxChunks) return { selected: [...chunks], dropped: 0 };
  if (maxChunks === 1) return { selected: [chunks[0]!], dropped: chunks.length - 1 };
  const step = (chunks.length - 1) / (maxChunks - 1);
  const selected: string[] = [];
  for (let i = 0; i < maxChunks; i++) selected.push(chunks[Math.round(i * step)]!);
  return { selected, dropped: chunks.length - maxChunks };
}

/**
 * 当前块的配额。
 *
 * 用 floor 而不是 ceil：宁可少用总上限，也要保证**每一块都分得到至少 1 条**，
 * 这样尾部的块不会因为前面的块把总额度吃光而永远轮不到（那等于又丢中间/尾部）。
 */
function perChunkQuota(
  remainingTotal: number,
  chunksLeft: number,
  maxPerChunk: number = DISTILL_MAX_ITEMS,
): number {
  const fair = Math.floor(remainingTotal / Math.max(1, chunksLeft));
  return Math.max(1, Math.min(maxPerChunk, fair));
}

interface ParsedFact {
  text: string;
  tags: string[];
  keywords: string[];
  client?: string;
}

interface ParsedKeyword {
  term: string;
  note?: string;
  tags: string[];
  client?: string;
}

interface ParsedItems {
  keywords: ParsedKeyword[];
  items: ParsedFact[];
  /** 是否真的解析出了 JSON（`[]` / 空对象也算合法，只是没有内容） */
  valid: boolean;
}

function stringArray(value: unknown, max = 12): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = String(item ?? "").trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function parseKeywordItem(raw: unknown): ParsedKeyword | undefined {
  if (typeof raw === "string") {
    const term = raw.trim();
    return term ? { term, tags: [] } : undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const term = String(rec.term ?? rec.keyword ?? rec.name ?? "").trim();
  if (!term) return undefined;
  const note = String(rec.note ?? rec.desc ?? rec.description ?? "").trim();
  const tags = stringArray(rec.tags, 6);
  const client = typeof rec.client === "string" && rec.client.trim() ? rec.client.trim() : undefined;
  return {
    term,
    ...(note ? { note: note.slice(0, 120) } : {}),
    tags,
    ...(client ? { client } : {}),
  };
}

function parseFactItem(raw: unknown): ParsedFact | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const text = typeof rec.text === "string" ? rec.text.trim() : "";
  if (!text) return undefined;
  const tags = stringArray(rec.tags, 8);
  const keywords = stringArray(rec.keywords, 12);
  const client = typeof rec.client === "string" && rec.client.trim() ? rec.client.trim() : undefined;
  return { text, tags, keywords, ...(client ? { client } : {}) };
}

/**
 * 宽容解析：模型可能包了 ```json ``` 或加了说明文字。
 * 优先解析新格式（{keywords,conclusions}），失败时回退旧格式（JSON 数组）。
 */
function parseItems(raw: string): ParsedItems {
  const trimmed = raw.trim();
  const empty: ParsedItems = { keywords: [], items: [], valid: false };

  // 新格式：对象
  const objStart = trimmed.indexOf("{");
  const objEnd = trimmed.lastIndexOf("}");
  if (objStart !== -1 && objEnd > objStart) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed.slice(objStart, objEnd + 1));
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const rawKeywords = Array.isArray(rec.keywords) ? rec.keywords : [];
      const rawFacts = Array.isArray(rec.conclusions)
        ? rec.conclusions
        : Array.isArray(rec.facts)
          ? rec.facts
          : Array.isArray(rec.items)
            ? rec.items
            : undefined;
      if (rawFacts !== undefined || Array.isArray(rec.keywords)) {
        const keywords: ParsedKeyword[] = [];
        for (const item of rawKeywords) {
          const kw = parseKeywordItem(item);
          if (kw) keywords.push(kw);
          if (keywords.length >= DISTILL_MAX_KEYWORDS) break;
        }
        const items: ParsedFact[] = [];
        for (const item of rawFacts ?? []) {
          const fact = parseFactItem(item);
          if (fact) items.push(fact);
          if (items.length >= DISTILL_MAX_ITEMS) break;
        }
        return { keywords, items, valid: true };
      }
      // 单个事实对象（少见）：{text, ...}
      const single = parseFactItem(rec);
      if (single) return { keywords: [], items: [single], valid: true };
    }
  }

  // 旧格式：JSON 数组（视为 conclusions，没有关键词条目）
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return empty;
  }
  if (!Array.isArray(parsed)) return empty;
  const items: ParsedFact[] = [];
  for (const item of parsed) {
    const fact = parseFactItem(item);
    if (fact) items.push(fact);
    if (items.length >= DISTILL_MAX_ITEMS) break;
  }
  return { keywords: [], items, valid: true };
}

interface ChunkRunResult {
  keywords: ParsedKeyword[];
  items: ParsedFact[];
  chunks: number;
  chunkCalls: number;
  failedChunks: number;
  duplicates: number;
  keywordDuplicates: number;
  inputChars: number;
  outputChars: number;
  warnings: string[];
  /** 全部块都失败时的错误摘要 */
  fatalError?: string;
}

/** 逐块蒸馏并汇总关键词与结论（纯读；写 L1/L2 由调用方做，保证失败隔离）。 */
async function runChunks(
  opts: DistillOptions,
  chunks: readonly string[],
  maxItemsTotal: number,
  maxKeywordsTotal: number,
  warnings: string[],
): Promise<ChunkRunResult> {
  const items: ParsedFact[] = [];
  const keywords: ParsedKeyword[] = [];
  const seen = new Set<string>();
  const keywordSeen = new Map<string, ParsedKeyword>();
  let chunkCalls = 0;
  let failedChunks = 0;
  let duplicates = 0;
  let keywordDuplicates = 0;
  let inputChars = 0;
  let outputChars = 0;
  const failures: string[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const remainingItems = maxItemsTotal - items.length;
    const remainingKeywords = maxKeywordsTotal - keywords.length;
    if (remainingItems <= 0 && remainingKeywords <= 0) {
      warnings.push(`达到单次蒸馏总量上限（结论 ${maxItemsTotal} / 关键词 ${maxKeywordsTotal}），跳过剩余 ${chunks.length - i} 块`);
      break;
    }
    const chunk = chunks[i]!;
    inputChars += chunk.length;

    let raw: string;
    try {
      raw = await opts.llm.complete({
        model: opts.model,
        system: DISTILL_INSTRUCTION,
        messages: [{ role: "user", content: [{ type: "text", text: chunk }] }],
        maxTokens: 3072,
      });
    } catch (err) {
      // 单块失败不拖累其它块：记一条 warning，继续下一块
      failedChunks++;
      const message = `第 ${i + 1}/${chunks.length} 块蒸馏失败：${errorText(err)}`;
      warnings.push(message);
      failures.push(message);
      continue;
    }
    chunkCalls++;
    outputChars += raw.length;

    const parsed = parseItems(raw);
    if (!parsed.valid) {
      warnings.push(`第 ${i + 1}/${chunks.length} 块返回的不是 JSON 对象/数组，已跳过`);
      continue;
    }
    if (parsed.items.length === 0 && parsed.keywords.length === 0) continue; // 空块正常

    // 关键词没有 client 时，用本块结论里出现最多的 client 补齐（保证能归进 L2 场景）
    const clientCount = new Map<string, number>();
    for (const fact of parsed.items) {
      if (!fact.client) continue;
      clientCount.set(fact.client, (clientCount.get(fact.client) ?? 0) + 1);
    }
    const chunkClient = [...clientCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

    if (remainingKeywords > 0) {
      const keywordQuota = perChunkQuota(remainingKeywords, chunks.length - i, DISTILL_MAX_KEYWORDS);
      let takenKeywords = 0;
      for (const kw of parsed.keywords) {
        if (takenKeywords >= keywordQuota || keywords.length >= maxKeywordsTotal) break;
        const key = normalizeFactText(kw.term);
        if (!key) continue;
        const existing = keywordSeen.get(key);
        if (existing) {
          keywordDuplicates++;
          if (!existing.note && kw.note) existing.note = kw.note;
          existing.tags = [...new Set([...existing.tags, ...kw.tags])].slice(0, 6);
          if (!existing.client && kw.client) existing.client = kw.client;
          continue;
        }
        if (!kw.client && chunkClient) kw.client = chunkClient;
        keywordSeen.set(key, kw);
        keywords.push(kw);
        takenKeywords++;
      }
    }

    if (remainingItems > 0) {
      const quota = perChunkQuota(remainingItems, chunks.length - i);
      let taken = 0;
      for (const item of parsed.items) {
        if (taken >= quota || items.length >= maxItemsTotal) break;
        const key = normalizeFactText(item.text);
        if (seen.has(key)) {
          duplicates++;
          continue;
        }
        seen.add(key);
        items.push(item);
        taken++;
      }
    }
  }

  // 全部块都失败才返回 error；模型返回空数组/空对象属于"没产出"，不是失败
  const fatalError =
    chunkCalls === 0 && failedChunks > 0
      ? `全部 ${failedChunks} 块蒸馏失败：${failures[0] ?? "未知错误"}${
          failures.length > 1 ? `；其余 ${failures.length - 1} 块同样失败` : ""
        }`
      : undefined;

  return {
    keywords,
    items,
    chunks: chunks.length,
    chunkCalls,
    failedChunks,
    duplicates,
    keywordDuplicates,
    inputChars,
    outputChars,
    warnings,
    ...(fatalError ? { fatalError } : {}),
  };
}

/**
 * 蒸馏一次。**永不 throw** —— 失败返回 error 字段，让调用方（fire-and-forget）安全。
 */
export async function distill(opts: DistillOptions): Promise<DistillResult> {
  // 兜底：任何没预料到的异常（fs 权限、可选的 emit 回调抛错……）都不能穿透到宿主。
  try {
    return await distillOnce(opts);
  } catch (err) {
    return { written: [], keywordsWritten: [], promoted: [], empty: false, error: errorText(err) };
  }
}

async function distillOnce(opts: DistillOptions): Promise<DistillResult> {
  if (opts.messages.length === 0) return { written: [], keywordsWritten: [], promoted: [], empty: true };

  const warnings: string[] = [];
  const maxItemsTotal = Math.max(
    1,
    Math.floor(opts.maxItemsTotal ?? distillMaxItemsTotal()),
  );
  const maxKeywordsTotal = Math.max(
    1,
    Math.floor(opts.maxKeywordsTotal ?? distillMaxKeywordsTotal()),
  );
  const maxChunks = Math.max(0, Math.floor(opts.maxChunks ?? distillMaxChunks()));

  // ── ① 切块：每块 ≤24k 字符，尽量按行/句子边界切；空块不产出 ──
  let chunks = chunkMessages(opts.messages, DISTILL_INPUT_MAX_CHARS);
  if (chunks.length === 0) return { written: [], keywordsWritten: [], promoted: [], empty: true };
  if (maxChunks > 0 && chunks.length > maxChunks) {
    const sampled = sampleChunks(chunks, maxChunks);
    warnings.push(
      `原文切出 ${chunks.length} 块，超过单次上限 ${maxChunks} 块：按头/中/尾均匀抽样，跳过 ${sampled.dropped} 块`,
    );
    chunks = sampled.selected;
  }

  // ── ② 逐块蒸馏（单块失败只记 warning） ──
  const run = await runChunks(opts, chunks, maxItemsTotal, maxKeywordsTotal, warnings);
  const base = {
    written: [] as AtomicMemory[],
    keywordsWritten: [] as AtomicMemory[],
    promoted: [] as AtomicMemory[],
    chunks: run.chunks,
    chunkCalls: run.chunkCalls,
    failedChunks: run.failedChunks,
    duplicates: run.duplicates,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  };
  if (run.fatalError) return { ...base, empty: false, error: run.fatalError };
  if (run.items.length === 0 && run.keywords.length === 0) return { ...base, empty: true };

  const seqRange = opts.sourceSeqs[0];
  const source = seqRange
    ? [{ session: seqRange.session, start: seqRange.start, end: seqRange.end }]
    : [];

  // ── ③ 写 L1：先写关键词条目，再写结论条目（单条写失败也不影响其它条） ──
  const writtenKeywords: AtomicMemory[] = [];
  for (const kw of run.keywords) {
    try {
      const entry = appendL1(
        {
          text: kw.term,
          kind: "keyword",
          keywords: [kw.term],
          ...(kw.note ? { note: kw.note } : {}),
          tags: kw.tags,
          promptVersion: DISTILL_PROMPT_VERSION,
          sourceSeqs: source,
          ...(opts.role ? { role: opts.role } : {}),
          ...(kw.client ? { client: kw.client } : {}),
        },
        { approved: false, ...(opts.dir ? { dir: opts.dir } : {}) },
      );
      if (entry) writtenKeywords.push(entry);
    } catch (err) {
      warnings.push(`写关键词条目失败（这条跳过）：${errorText(err)}`);
    }
  }

  const written: AtomicMemory[] = [];
  for (const item of run.items) {
    try {
      const entry = appendL1(
        {
          text: item.text,
          kind: "conclusion",
          keywords: item.keywords,
          tags: item.tags,
          promptVersion: DISTILL_PROMPT_VERSION,
          sourceSeqs: source,
          ...(opts.role ? { role: opts.role } : {}),
          ...(item.client ? { client: item.client } : {}),
        },
        { approved: false, ...(opts.dir ? { dir: opts.dir } : {}) },
      );
      if (entry) written.push(entry);
    } catch (err) {
      warnings.push(`写 L1 失败（这条跳过）：${errorText(err)}`);
    }
  }

  // 候选池转正：同一条事实被独立蒸馏到 ≥N 次才算稳定（仍然只跑一次）
  let promoted: AtomicMemory[] = [];
  try {
    promoted = autoPromoteL1({ ...(opts.dir ? { dir: opts.dir } : {}) }).promoted;
  } catch (err) {
    warnings.push(`L1 自动转正失败：${errorText(err)}`);
  }

  // ── ④ L2：所有块写完后**只调用一次** ──
  // 失败只影响 L2，不影响 L1；场景阈值/成本由 mergeL1ToL2 内部规则门控制。
  let l2: MergeL1Result | undefined;
  let l2Error: string | undefined;
  if (opts.autoL2 !== false) {
    try {
      l2 = await mergeL1ToL2({
        role: opts.role ?? "team",
        llm: opts.llm,
        model: opts.model,
        ...(opts.dir ? { dir: opts.dir } : {}),
        ...(opts.l2MinFacts !== undefined ? { minFacts: opts.l2MinFacts } : {}),
        ...(opts.emit ? { emit: opts.emit } : {}),
      });
    } catch (err) {
      l2Error = errorText(err);
    }
  }

  const result: DistillResult = {
    written,
    keywordsWritten: writtenKeywords,
    promoted,
    ...(l2 ? { l2 } : {}),
    ...(l2Error ? { l2Error } : {}),
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
    empty: written.length === 0 && writtenKeywords.length === 0,
    chunks: run.chunks,
    chunkCalls: run.chunkCalls,
    failedChunks: run.failedChunks,
    duplicates: run.duplicates,
  };

  // 事件回调不该影响蒸馏结果：失败只吞掉（事件是旁路，不是结果）
  try {
    opts.emit?.("memory/distill", {
      items: written.length,
      keywords: writtenKeywords.length,
      promoted: promoted.length,
      l2Scenes: l2?.updated.length ?? 0,
      chars: run.outputChars,
      inputChars: run.inputChars,
      chunks: run.chunks,
      chunkCalls: run.chunkCalls,
      failedChunks: run.failedChunks,
      duplicates: run.duplicates,
      keywordDuplicates: run.keywordDuplicates,
      warnings: warnings.length,
      version: DISTILL_PROMPT_VERSION,
    });
  } catch {
    /* 观测回调失败不影响已经写好的记忆 */
  }
  return result;
}
