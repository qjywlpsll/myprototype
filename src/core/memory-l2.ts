/**
 * L1 → L2 场景记忆合成器。
 *
 * 设计（用户 2026-12-05 明确）：
 *   压缩 → 从 L0 日志蒸馏出 L1 关键事实 → **L1 攒够后进一步压缩成 L2 场景记忆**。
 *   L2 只保留"做过什么开发/调研、最后结果、最重要链路/关键结论"这类场景级信息，
 *   不保留 L1 的原子细节；细节仍可在 L1 里检索。
 *
 * 触发：distill() 写完 L1 后自动调用。规则门：
 *   - 只处理带 client（客户/项目/方向短名）的事实；
 *   - 同一场景未吸收事实达到阈值才合成（新场景默认 3 条，已有场景默认 2 条）；
 *   - 每次最多合成 maxScenes 个场景，避免一次压缩打爆调用数；
 *   - 合成失败只跳过，绝不写半篇 L2，也不影响 L1。
 *
 * 写完后：把这批 L1 晋升进正式库（候选先转正）并 markAbsorbed（检索降权），
 * 避免同一细节既在 L2 又在 L1 反复冒出来。
 */

import type { Llm } from "../domain/index.ts";
import {
  isL1Invalid,
  markAbsorbed,
  promoteL1,
  readL1,
  readL2,
  readL2Meta,
  writeL2,
  type AtomicMemory,
  type SourceRef,
} from "./memory.ts";

/** 与 memory.ts 的 CLIENT_RE 保持一致（这里再校验一次，防止模型给路径穿越串）。 */
const CLIENT_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5_-]{0,63}$/;

export const L2_SYNTH_PROMPT_VERSION = "l2-synth-v1";

export const L2_SYNTH_INSTRUCTION = `你是一个场景记忆合成器。把同一场景（客户/项目/研究方向）的原子事实，进一步压缩成一篇**场景级**记忆，供以后快速回忆"这件事做到哪了、结果怎么样、关键链路是什么"。

你会收到：
- 场景名（client）
- 已有的场景记忆（可能为空）
- 新的事实列表（每条一句话）

输出严格 JSON（不要 markdown 代码块、不要解释）：
{"title":"标题（<=40字）","summary":"一句话摘要（<=200字）","content":"Markdown 正文"}

content 必须包含以下小节，顺序固定；没有信息的小节写 "(none)"，不要省略：
## 场景与目标
## 做过什么（开发/调研/交付/推进）
## 最后结果
## 最重要的链路 / 关键结论
## 下一步

规则：
1. 只使用给定事实和已有场景，**不要编造**；事实里没有的数字、路径、结论一个字都不加。
2. 合并已有场景时：保留仍成立的内容，更新过时的结果，新事实并进对应小节；不要照抄重复。
3. 只保留场景级信息：做过什么、结果、关键链路/结论、下一步。原子细节和过程不要堆进来。
4. 保留关键数字、文件路径、决策和明确结论。
5. 全文（content）不超过 3000 字。`;

export interface SynthesizeInput {
  role: string;
  client: string;
  facts: readonly AtomicMemory[];
  existing?: string;
}

export interface SceneSynthesis {
  title: string;
  summary: string;
  content: string;
}

export interface MergeL1Options {
  /** 写入 L2 的角色目录（默认 team） */
  role?: string;
  llm: Pick<Llm, "complete">;
  model: string;
  dir?: string;
  /** 新场景至少几条事实才合成（默认 3） */
  minFacts?: number;
  /** 一次最多合成几个场景（默认 3） */
  maxScenes?: number;
  emit?: (type: string, data: Record<string, unknown>) => void;
}

export interface L2Update {
  client: string;
  title: string;
  facts: number;
  promoted: number;
  absorbed: number;
}

export interface MergeL1Result {
  updated: L2Update[];
  skipped: Array<{ client: string; facts: number; reason: string }>;
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseSynthesis(raw: string): SceneSynthesis | undefined {
  const text = raw.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const rec = parsed as Record<string, unknown>;
  const title = typeof rec.title === "string" ? rec.title.trim() : "";
  const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
  const content = typeof rec.content === "string" ? rec.content.trim() : "";
  if (!title || !summary || !content) return undefined;
  return { title: title.slice(0, 80), summary, content };
}

function renderFacts(facts: readonly AtomicMemory[]): string {
  return facts
    .map((m) => {
      const tags = m.tags.length > 0 ? ` [${m.tags.join(", ")}]` : "";
      return `- ${m.text}${tags}`;
    })
    .join("\n");
}

/** 调一次模型合成场景；失败返回 undefined（调用方跳过，不写半篇 L2）。 */
async function synthesize(
  input: SynthesizeInput,
  llm: Pick<Llm, "complete">,
  model: string,
): Promise<SceneSynthesis | undefined> {
  if (input.facts.length === 0) return undefined;
  const existingBlock = input.existing?.trim()
    ? `已有场景记忆（需要合并，保留仍成立的内容）：\n---\n${input.existing.trim().slice(0, 6000)}\n---`
    : "已有场景记忆：暂无（这是第一次为该场景建 L2）";
  const prompt = [
    `场景名（client）：${input.client}`,
    "",
    existingBlock,
    "",
    `新事实（${input.facts.length} 条）：`,
    renderFacts(input.facts),
  ].join("\n");
  let raw: string;
  try {
    raw = await llm.complete({
      model,
      system: L2_SYNTH_INSTRUCTION,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      maxTokens: 4096,
    });
  } catch {
    return undefined;
  }
  return parseSynthesis(raw);
}

/**
 * 扫描未吸收的 L1（正式 + 候选），按 client 分组，达到阈值就合成/更新 L2。
 * 永不 throw：失败只进 skipped，交给下一次压缩重试。
 */
export async function mergeL1ToL2(opts: MergeL1Options): Promise<MergeL1Result> {
  const dir = opts.dir;
  const role = opts.role ?? "team";
  const minFacts = Math.max(2, opts.minFacts ?? 3);
  const maxScenes = Math.max(1, opts.maxScenes ?? 3);
  const result: MergeL1Result = { updated: [], skipped: [] };

  let approved: AtomicMemory[] = [];
  let candidates: AtomicMemory[] = [];
  try {
    approved = readL1(dir ? { dir } : {});
    candidates = readL1(dir ? { approved: false, dir } : { approved: false });
  } catch {
    return result;
  }
  const approvedIds = new Set(approved.map((m) => m.id));
  const candidateIds = new Set(candidates.map((m) => m.id));

  // 按 client 聚合未吸收事实；同一文本只留一条（正式库优先）。
  // 已失效（被新事实替代 / 显式 forget）的事实不再参与合成：否则旧结论会被重新写回 L2。
  const byClient = new Map<string, Map<string, AtomicMemory>>();
  const add = (m: AtomicMemory): void => {
    if (m.absorbed) return;
    if (isL1Invalid(m)) return;
    const client = m.client?.trim();
    if (!client || !CLIENT_RE.test(client)) return;
    const group = byClient.get(client) ?? new Map<string, AtomicMemory>();
    const key = normalize(m.text);
    const previous = group.get(key);
    if (!previous || (!approvedIds.has(previous.id) && approvedIds.has(m.id))) {
      group.set(key, m);
    }
    byClient.set(client, group);
  };
  for (const m of approved) add(m);
  for (const m of candidates) add(m);

  const groups = [...byClient.entries()]
    .map(([client, factsMap]) => ({ client, facts: [...factsMap.values()] }))
    .sort((a, b) => b.facts.length - a.facts.length);

  for (const { client, facts } of groups) {
    if (result.updated.length >= maxScenes) break;
    let existing: string | undefined;
    try {
      existing = readL2(role, client, dir);
    } catch {
      result.skipped.push({ client, facts: facts.length, reason: "client/role 不合法" });
      continue;
    }
    // 新场景 3 条起；已有场景 2 条新事实就值得更新
    const need = existing ? Math.max(2, minFacts - 1) : minFacts;
    if (facts.length < need) {
      result.skipped.push({ client, facts: facts.length, reason: `不足 ${need} 条` });
      continue;
    }

    const synthesis = await synthesize({ role, client, facts, ...(existing ? { existing } : {}) }, opts.llm, opts.model);
    if (!synthesis) {
      result.skipped.push({ client, facts: facts.length, reason: "模型合成失败/输出不合法" });
      continue;
    }

    const tags = [...new Set(facts.flatMap((m) => m.tags))].slice(0, 12);
    const sourceSeqs: SourceRef[] = [];
    const seenSource = new Set<string>();
    for (const m of facts) {
      for (const ref of m.sourceSeqs) {
        const key = `${ref.session}:${ref.start}:${ref.end}`;
        if (seenSource.has(key)) continue;
        seenSource.add(key);
        sourceSeqs.push(ref);
      }
    }

    // 先把这篇 L2 用到的 L1 候选转正，得到最终会存在于正式库里的 L1 id 集合。
    // 写 L2 时把这些 id 硬记录进来源；写成功后再标记 absorbed（写失败则不误标）。
    const candidateIdList = facts.filter((m) => candidateIds.has(m.id)).map((m) => m.id);
    const promoted = candidateIdList.length > 0 ? promoteL1(candidateIdList, dir) : { promoted: [], dropped: [] };
    const toAbsorb = new Set<string>();
    for (const m of facts) if (approvedIds.has(m.id) && !m.absorbed) toAbsorb.add(m.id);
    for (const m of promoted.promoted) toAbsorb.add(m.id);
    // 候选因"正式库已有同义文本"被丢弃时，来源应指向那条已存在的正式条目
    if (promoted.dropped.length > 0) {
      const latestApproved = readL1(dir ? { dir } : {});
      for (const id of promoted.dropped) {
        const fact = facts.find((m) => m.id === id);
        if (!fact) continue;
        const match = latestApproved.find((m) => !isL1Invalid(m) && normalize(m.text) === normalize(fact.text));
        if (match) toAbsorb.add(match.id);
      }
    }
    // 累计来源：冷场景（retired）也要算进去，否则一退役就把历史链路丢了。
    const existingMeta = readL2Meta(role, client, dir);
    const sourceL1Ids = [...new Set([...toAbsorb, ...(existingMeta?.sourceL1Ids ?? [])])];

    try {
      writeL2(
        {
          role,
          client,
          title: synthesis.title,
          summary: synthesis.summary,
          content: synthesis.content,
          tags,
          sourceSeqs: sourceSeqs.slice(0, 20),
          sourceL1Ids,
          promptVersion: L2_SYNTH_PROMPT_VERSION,
        },
        dir,
      );
    } catch {
      result.skipped.push({ client, facts: facts.length, reason: "写 L2 失败（路径/权限）" });
      continue;
    }

    // L2 落盘成功后才把 L1 标记为"已被场景吸收"（检索降权）。
    const absorbed = markAbsorbed([...toAbsorb], dir ? dir : undefined);

    const update: L2Update = {
      client,
      title: synthesis.title,
      facts: facts.length,
      promoted: promoted.promoted.length,
      absorbed,
    };
    result.updated.push(update);
    opts.emit?.("memory/l2", update);
  }

  return result;
}
