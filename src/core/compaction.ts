/**
 * 压缩：对照 DSH packages/compaction/compaction-basic/src/region.ts。
 *
 * 三条关键逻辑：
 *   1. 从 surface 挑一段区间（永远跳过第 0 号节点 = 系统提示词）
 *   2. 把这段投影成消息，交给 summarizer 生成摘要
 *   3. 追加一条带 surfaceOp:'replace' 的 user/message —— 1 个节点替换整段
 *
 * 日志一条都不删。被遮蔽的事件原地不动，只是 surface 不再指向它们。
 */

import type { Message } from "../domain/index.ts";
import { pairToolResults } from "./session.ts";
import type { Session } from "./session.ts";

const SUMMARY_OPEN = "<compacted-summary>";
const SUMMARY_CLOSE = "</compacted-summary>";

const CHECKPOINT_PREAMBLE =
  "这是自动生成的检查点，浓缩了此前一段对话以释放上下文。把其中的内容当作已确立的背景，不要复述它，直接从后面的消息继续任务，也不要提及这个检查点本身。";

/** 摘要指令：照搬 DSH 的 8 段结构，因为那 8 段是它的经验沉淀。 */
export const COMPACTION_INSTRUCTION = `你是一个压缩引擎。把上面的对话浓缩成结构化检查点，让另一个模型能在不损失关键上下文的情况下继续工作。

严格按下面的 Markdown 结构输出，每一节都要保留，顺序不变。用简短的条目，不要写段落。空的一节写 "(none)"，不要省略任何一节。

## Primary Request and Intent
- [用户最初和演变的目标；措辞重要时逐字引用]

## Key Technical Concepts
- [技术栈、框架、约定]

## Files and Code
- [精确路径：为什么重要，关键改动或片段]

## Errors and Fixes
- [错误：如何解决，以及相关用户反馈]

## Pending Jobs
- [明确要求但尚未完成的工作]

## Current Work
- [检查点这一刻正在做什么]

## Next Step
- [紧接最近请求的下一步动作，或 "(none)"]

## Critical Context
- [决策及其理由、约束、用户偏好、未决问题、继续所需的数据]

规则：
- 保留精确的文件路径、命令、错误字符串、标识符、数值、函数签名。
- 忠实记录用户反馈与明确指令，尤其是纠正。
- 如果对话里已有 <compacted-summary> 块，那是之前的检查点：不要照抄，保留仍成立的事实、丢掉过时的、把新信息合并进同一结构。
- 只输出检查点文本，不要调用工具。`;

export interface Summarizer {
  (messages: Message[]): Promise<string>;
}

/**
 * 把待压缩区间的消息转成**纯文本转录**再交给摘要模型。
 *
 * 为什么必须转：DeepSeek 的 Anthropic 兼容端点要求"带 tool_use 的 assistant 轮
 * 必须把当时的 thinking 块原样带回"，否则按 tool_call_id 回捞，回捞失败直接 400
 * （`The content[].thinking in the thinking mode must be passed back to the API`）。
 * 本 harness 目前不保存 thinking 增量，压缩又把历史切块/重排，回捞会失败。
 *
 * 摘要本来也不需要工具协议：把 tool-call / tool-result 摊平成带 id 的文本，
 * 只保留 user/assistant 两种角色、相邻同角色合并、首条必须是 user，
 * 这样请求既小又不会被 thinking 校验卡住。
 */
export function asPlainTextMessages(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  const push = (role: "user" | "assistant", text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.content.push({ type: "text", text: trimmed });
      return;
    }
    out.push({ role, content: [{ type: "text", text: trimmed }] });
  };

  for (const message of messages) {
    const parts: string[] = [];
    for (const block of message.content) {
      switch (block.type) {
        case "text":
          parts.push(block.text);
          break;
        case "tool-call":
          parts.push(
            `【调用工具】${block.name}（id=${block.id}）\n参数：${JSON.stringify(block.input).slice(0, 2000)}`,
          );
          break;
        case "tool-result":
          parts.push(
            `【工具结果】${block.toolCallId}${block.isError ? "（错误）" : ""}\n${block.content.slice(0, 2000)}`,
          );
          break;
        case "image":
          parts.push(`【图片 ${block.image.mediaType}】`);
          break;
      }
    }
    const text = parts.join("\n").trim();
    if (!text) continue;
    push(message.role === "assistant" ? "assistant" : "user", text);
  }

  if (out.length === 0) return [{ role: "user", content: [{ type: "text", text: "（没有可摘要的文本内容）" }] }];
  if (out[0]!.role === "assistant") {
    out.unshift({ role: "user", content: [{ type: "text", text: "以下是待压缩的对话记录：" }] });
  }
  return out;
}

export interface CompactOptions {
  keepLast: number;
  minShadow?: number;
  summarize: Summarizer;
}

export interface CompactResult {
  compacted: boolean;
  reason?: string;
  /** 本次压了几段（锚点会把区间切成多段） */
  regions: number;
  shadowed?: number;
  /** 被遮蔽的日志 seq 列表（按出现顺序）。记忆蒸馏靠它溯源到原文。 */
  shadowedSeqs?: number[];
  summaryChars?: number;
  tokensBefore?: number;
  tokensAfter?: number;
}

/** 粗略 token 估算：中日韩约 1 token/字，英文约 3.6 字符/token。 */
export function estimateText(s: string): number {
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x2e80 && c <= 0x9fff) cjk++;
  }
  return Math.ceil(cjk * 1.05 + (s.length - cjk) / 3.6);
}

export function estimateMessages(messages: Message[]): number {
  let n = 0;
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === "text") n += estimateText(b.text);
    else if (b.type === "image") n += Math.max(1, Math.ceil((b.image.width * b.image.height) / 750));
      else if (b.type === "tool-call") n += estimateText(b.name) + estimateText(JSON.stringify(b.input)) + 12;
      else n += estimateText(b.content) + 12;
    }
  }
  return n;
}

interface Run {
  start: number;
  end: number;
}

/**
 * 从区间里切出所有「连续且不含受保护节点」的段。
 * 锚点就是不压缩的边界：它们把可压缩区间切成若干段，各段独立压缩。
 */
function splitRuns(session: Session, nodes: readonly number[], first: number, last: number): Run[] {
  const runs: Run[] = [];
  let start = -1;
  for (let i = first; i < last; i++) {
    const blocked = session.isProtected(nodes[i]);
    if (blocked) {
      if (start !== -1) {
        runs.push({ start, end: i });
        start = -1;
      }
      continue;
    }
    if (start === -1) start = i;
  }
  if (start !== -1) runs.push({ start, end: last });
  return runs;
}

export async function compact(session: Session, opts: CompactOptions): Promise<CompactResult> {
  const nodes = session.nodes;
  const minShadow = opts.minShadow ?? 2;
  const tokensBefore = estimateMessages(session.deriveMessages());

  // 节点 0 通常是系统提示词；会话也可能没有 system/message，不能盲目跳过第一条用户消息。
  const first = nodes.length > 0 && session.log[nodes[0]!]?.type === "system/message" ? 1 : 0;
  const last = nodes.length - opts.keepLast;
  if (last <= first) {
    return { compacted: false, regions: 0, reason: `可压缩区间不足（需要 ${minShadow}，实际 ${Math.max(0, last - first)}）` };
  }

  // 锚点把区间切成多段；每段各自修边界、各自压缩。
  const runs = splitRuns(session, nodes, first, last);

  // 阶段 ①：先把所有区间规划好、摘要好 —— **这一步只读，不碰日志**。
  //
  // 为什么不能边规划边写：
  //   1. 摘要可能失败（网络/模型报错）。边写边摘要会留下"第一个区间写了、第二个
  //      区间没写"的半截压缩；
  //   2. runs 的下标是按**压缩前**的 surface 算的。一旦先写了一个 replace，
  //      nodes 数组会变短，后面 run 的下标全部错位 —— 2026-12-03 23:03 的真实事故：
  //      3 个锚点分段，第一段写完后第二段 replace 抛错，留下一条没有 replace 的孤儿 summary。
  //
  // 阶段 ② 才写日志：summary 事件不进 surface，先按自然顺序写；replace 从右往左写，
  // 保证每个 startSeq/endSeq 落到 append 时仍指向原来那些节点（左边区间永远不受右边影响）。
  interface PlannedRegion {
    startSeq: number;
    endSeq: number;
    region: number[];
    text: string;
    originalMessages: number;
  }

  const plans: PlannedRegion[] = [];
  const skipped: string[] = [];

  for (const run of runs) {
    let end = run.end;

    // 边界对齐：不能切断 tool-call / tool-result 配对
    // DSH 原文："... is not a balanced boundary (would split a step's tool-call/result pair)"
    while (end < nodes.length && !session.isProtected(nodes[end]) && !isBalancedBoundary(session, nodes, end)) {
      end++;
    }
    while (end > run.start && !isBalancedBoundary(session, nodes, end)) {
      end--;
    }
    if (end - run.start < minShadow) {
      skipped.push(`[${run.start},${run.end}) 对齐后不足 ${minShadow}`);
      continue;
    }

    const region = nodes.slice(run.start, end);
    const startSeq = region[0];
    const endSeq = region[region.length - 1];
    if (startSeq === undefined || endSeq === undefined) continue;

    const regionMessages: Message[] = [];
    for (const seq of region) {
      const m = session.deriveEventMessage(session.log[seq]);
      if (m) regionMessages.push(m);
    }
    if (regionMessages.length === 0) {
      skipped.push(`[${run.start},${run.end}) 无可投影消息`);
      continue;
    }

    // 摘要请求也必须是合法请求形状：把 tool_result 排回 tool_use 后面。
    // 历史里可能有"调用与结果之间插了别的消息"的旧痕迹（多进程写坏过的会话），
    // 不重排的话摘要请求本身就会 400。
    const summaryInput = pairToolResults(regionMessages);
    const body = await opts.summarize(summaryInput);
    plans.push({
      startSeq,
      endSeq,
      region,
      originalMessages: regionMessages.length,
      text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN}\n${body.trim()}\n${SUMMARY_CLOSE}`,
    });
  }

  if (plans.length === 0) {
    return {
      compacted: false,
      regions: 0,
      reason: skipped.length > 0 ? skipped.join("; ") : "没有可压缩的区间",
      tokensBefore,
    };
  }

  // 阶段 ① 完成、写日志之前：先做台账硬校验。
  // 同一段原文若已被消费过，直接拒绝——绝不能先写 summary 再事后告警。
  session.assertCompactionAvailable(plans.map((p) => ({ startSeq: p.startSeq, endSeq: p.endSeq })));

  // 阶段 ②：写日志（只追加）。
  const summarySeqs = plans.map(
    (plan) =>
      session.append("compaction/summary", {
        shadowedSeqs: plan.region,
        originalMessages: plan.originalMessages,
        summary: plan.text,
      }).event.seq,
  );
  for (let i = plans.length - 1; i >= 0; i--) {
    const plan = plans[i]!;
    // 先写摘要事件（纯日志，不进 surface），再写 replace：sourceEventSeqs 必须覆盖全部被遮蔽节点。
    session.append(
      "user/message",
      { message: { role: "user", content: [{ type: "text", text: plan.text }] } satisfies Message },
      { op: "replace", startSeq: plan.startSeq, endSeq: plan.endSeq, sourceEventSeqs: [summarySeqs[i]!, ...plan.region] },
    );
  }

  const shadowedSeqs = plans.flatMap((plan) => plan.region);
  // 压缩台账：记录"这段原文已被消费一次"（重复区间会被 recordCompaction 拒绝）。
  // 台账写失败不影响已提交的压缩；只提示，留给下一次审计。
  try {
    session.recordCompaction({
      startSeq: Math.min(...plans.map((p) => p.startSeq)),
      endSeq: Math.max(...plans.map((p) => p.endSeq)),
      regions: plans.map((p) => ({ startSeq: p.startSeq, endSeq: p.endSeq })),
      summarySeqs,
      artifact: "summary",
    });
  } catch (err) {
    console.warn(`[compaction] 压缩台账写入失败：${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    compacted: true,
    regions: plans.length,
    shadowed: shadowedSeqs.length,
    shadowedSeqs,
    summaryChars: plans.reduce((n, plan) => n + plan.text.length, 0),
    tokensBefore,
    tokensAfter: estimateMessages(session.deriveMessages()),
  };
}

/**
 * 边界 k 是否"平衡"：把 surface 切成 [0,k) 与 [k,n) 时，两半都不能有残缺的工具配对。
 *  - 保留区以 tool/result 开头 → 它的 tool-call 在被遮蔽区 → 孤儿结果
 *  - 被遮蔽区以带工具调用的 assistant 结尾 → 它的结果在保留区 → 半截调用
 */
function isBalancedBoundary(session: Session, nodes: readonly number[], k: number): boolean {
  if (k <= 0 || k >= nodes.length) return true;
  const nextNode = session.log[nodes[k]];
  if (!nextNode) return true;
  if (nextNode.type === "tool/result") return false;

  const prevNode = session.log[nodes[k - 1]];
  if (!prevNode) return true;
  if (prevNode.type === "assistant/message") {
    const msg = prevNode.data.message as Message | undefined;
    if (msg?.content.some((b) => b.type === "tool-call")) return false;
  }
  return true;
}
