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
 * 三条纪律
 * ============================================================================
 *
 * 1. **异步、不阻塞主循环**：蒸馏失败绝不能让一轮对话挂掉。所以 fire-and-forget
 *    + 内部 try/catch，错误只 emit 成 notice。
 * 2. **进候选池，不进正式库**：机器归纳出来的东西不该直接污染检索结果。
 *    人确认过才 `approved`。
 * 3. **有上限**：一次最多提炼 N 条，总字数封顶 —— 否则一次压缩能产出几十 KB，
 *    记忆库很快就变成第二个垃圾场。
 */

import type { Llm, Message } from "../domain/index.ts";
import { appendL1, type AtomicMemory } from "./memory.ts";

/** 单次蒸馏最多产出几条原子记忆。 */
export const DISTILL_MAX_ITEMS = 8;
/** 喂给蒸馏模型的原文上限（字符）。超了从尾部截（尾部通常更接近结论）。 */
export const DISTILL_INPUT_MAX_CHARS = 24_000;
/** 提炼版本号：改了 prompt 就加一，便于定位"哪一代蒸馏出的记忆有问题"。 */
export const DISTILL_PROMPT_VERSION = "distill-v1";

export const DISTILL_INSTRUCTION = `你是一个记忆蒸馏器。下面是一段**即将被压缩掉**的对话原文。

你的任务：从中提炼出**最多 ${DISTILL_MAX_ITEMS} 条**原子事实，供以后检索使用。

## 什么叫原子事实
一句话，独立可理解，不需要上下文就能看懂。形如：
- 「ACME 服装的预算上限是 8 万，决策人是运营总监」
- 「用户明确要求不要提交 git 代码」
- 「harness 在 Windows 上没有物理沙箱，shell 的边界是审批」

## 必须遵守
1. **只提炼真的出现在原文里的事**。原文没说的，一个字都不要补。
2. 不要提炼过程（"我们试了三次才成功"），只提炼**结论和事实**。
3. 不要提炼能从别处轻易推出的事（"用户在写代码"这种）。
4. 不要提炼闲聊、寒暄、工具调用噪音。
5. 每条不超过 100 字。宁少勿滥 —— **没有值得记的就返回空数组**。

## 输出格式
只输出一个 JSON 数组，不要任何解释、不要 markdown 代码块：
[{"text":"...","tags":["..."],"client":"客户名或省略"}]

如果不是 JSON 数组，就等于这次蒸馏失败。`;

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
  /** 事件发射器（可选） */
  emit?: (type: string, data: Record<string, unknown>) => void;
}

export interface DistillResult {
  /** 写进候选池的条目 */
  written: AtomicMemory[];
  /** 模型一次都没产出有效条目（正常情况，不是错误） */
  empty: boolean;
  error?: string;
}

/** 把消息数组拍成纯文本，供蒸馏模型阅读。 */
function flatten(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    const role = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.role;
    for (const block of m.content) {
      if (block.type === "text" && block.text.trim()) parts.push(`${role}: ${block.text.trim()}`);
      else if (block.type === "tool-call") parts.push(`${role}[调用 ${block.name}]: ${JSON.stringify(block.input).slice(0, 300)}`);
      else if (block.type === "tool-result") parts.push(`工具结果: ${block.content.slice(0, 500)}`);
    }
  }
  const text = parts.join("\n");
  if (text.length <= DISTILL_INPUT_MAX_CHARS) return text;
  // 超长时保头保尾：开头的背景 + 结尾的结论通常最值钱
  const head = text.slice(0, Math.floor(DISTILL_INPUT_MAX_CHARS * 0.4));
  const tail = text.slice(-Math.floor(DISTILL_INPUT_MAX_CHARS * 0.6));
  return `${head}\n\n…（中间省略 ${text.length - head.length - tail.length} 字符）…\n\n${tail}`;
}

/** 宽容解析：模型可能包了 ```json ``` 或加了说明文字。 */
function parseItems(raw: string): Array<{ text: string; tags: string[]; client?: string }> {
  const trimmed = raw.trim();
  // 先找 JSON 数组的边界
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ text: string; tags: string[]; client?: string }> = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) continue;
    const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t)).filter(Boolean) : [];
    const client = typeof rec.client === "string" && rec.client.trim() ? rec.client.trim() : undefined;
    out.push({ text, tags, ...(client ? { client } : {}) });
    if (out.length >= DISTILL_MAX_ITEMS) break;
  }
  return out;
}

/**
 * 蒸馏一次。**永不 throw** —— 失败返回 error 字段，让调用方（fire-and-forget）安全。
 */
export async function distill(opts: DistillOptions): Promise<DistillResult> {
  if (opts.messages.length === 0) return { written: [], empty: true };

  let raw: string;
  try {
    raw = await opts.llm.complete({
      model: opts.model,
      system: DISTILL_INSTRUCTION,
      messages: [{ role: "user", content: [{ type: "text", text: flatten(opts.messages) }] }],
      maxTokens: 1024,
    });
  } catch (err) {
    return { written: [], empty: false, error: err instanceof Error ? err.message : String(err) };
  }

  const items = parseItems(raw);
  if (items.length === 0) return { written: [], empty: true };

  const written: AtomicMemory[] = [];
  const seqRange = opts.sourceSeqs[0];
  for (const item of items) {
    const entry = appendL1(
      {
        text: item.text,
        tags: item.tags,
        promptVersion: DISTILL_PROMPT_VERSION,
        sourceSeqs: seqRange ? [{ session: seqRange.session, start: seqRange.start, end: seqRange.end }] : [],
        ...(opts.role ? { role: opts.role } : {}),
        ...(item.client ? { client: item.client } : {}),
      },
      { approved: false, ...(opts.dir ? { dir: opts.dir } : {}) },
    );
    if (entry) written.push(entry);
  }

  opts.emit?.("memory/distill", {
    items: written.length,
    chars: raw.length,
    version: DISTILL_PROMPT_VERSION,
  });
  return { written, empty: written.length === 0 };
}
