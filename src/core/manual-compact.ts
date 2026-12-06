/**
 * 手动压缩（Web 侧栏「压缩」按钮 / 之后可复用的 `/compact` 命令）。
 *
 * ============================================================================
 * 它和自动压缩的关系
 * ============================================================================
 *
 * 共用 core/compaction.ts 的机制，一步都不另起炉灶：
 *
 *   1. 从 surface 里挑一段可压缩区间（跳过系统提示词与锚点，边界对齐到
 *      tool-call / tool-result 配对）；
 *   2. 把这段投影成消息，交给模型生成检查点（compaction/summary 事件，纯日志）；
 *   3. 追加一条带 `surfaceOp: replace` 的 user/message —— **1 个节点替换整段**。
 *
 * 日志一条不删：被遮蔽的事件原地不动，只是 surface 不再指向它们。
 *
 * 区别只有两点：
 *   - **不看阈值**：用户点了就压（自动压缩在 loop 里按 contextBudget×threshold 触发）；
 *   - **摘要分段滚动**：大会话的可压缩区间可能有几十万 token，单次请求装不下。
 *     这里按 chunkTokens 切成若干段，把上一段摘要包进 `<compacted-summary>` 前缀
 *     喂给下一段，最后得到一份合并摘要。
 *
 * 计量展示、事件广播、记忆蒸馏归宿主（src/server）——这里只碰会话本身。
 */

import type { Message } from "../domain/index.ts";
import { compact, estimateMessages, asPlainTextMessages, type Summarizer } from "./compaction.ts";
import type { Session } from "./session.ts";

export interface CompactNowOptions {
  session: Session;
  /** 单次摘要调用（宿主注入 llm.complete；测试可注入假实现）。 */
  summarizeOnce: (messages: Message[], info: { chunk: number; total: number; tokens: number }) => Promise<string>;
  /** 保留最后多少个 surface 节点不压（默认 6，和 config.compactKeepLast 默认一致）。 */
  keepLast?: number;
  /** 单次摘要请求的消息 token 估算上限（默认 150k）。 */
  chunkTokens?: number;
  /** 进度/诊断事件（可选；宿主据此广播给页面）。 */
  emit?: (type: string, data: Record<string, unknown>) => void;
}

export interface CompactNowResult {
  compacted: boolean;
  reason?: string;
  keepLast: number;
  /** 一共调了几次摘要模型（分段滚动时 >1） */
  chunks: number;
  regions: number;
  shadowed?: number;
  summaryChars?: number;
  tokensBefore?: number;
  tokensAfter?: number;
  logLengthBefore: number;
  logLength: number;
  nodesBefore: number;
  nodesAfter: number;
  /** 被遮蔽的日志 seq（宿主拿去做记忆蒸馏等副作用） */
  shadowedSeqs?: number[];
}

const DEFAULT_CHUNK_TOKENS = 150_000;
const MIN_CHUNK_TOKENS = 5_000;

/**
 * 手动压缩一次。
 *
 * 失败（可压缩区间不足、摘要失败）不会写任何事件 —— 摘要异常时 compact() 在写日志前
 * 就抛出来了，所以"点了没反应但日志多了半截"这种状态不会出现。
 */
export async function compactNow(opts: CompactNowOptions): Promise<CompactNowResult> {
  const { session } = opts;
  const keepLast = Math.max(1, opts.keepLast ?? 6);
  const chunkTokens = Math.max(MIN_CHUNK_TOKENS, opts.chunkTokens ?? DEFAULT_CHUNK_TOKENS);
  const nodesBefore = session.nodeCount;
  const logLengthBefore = session.logLength;
  let chunks = 0;

  const summarize: Summarizer = async (regionMessages) => {
    const pieces = splitForSummary(regionMessages, chunkTokens);
    let rolling = "";
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      // 先摊平成纯文本：摘要不需要工具协议，也避免 DeepSeek 的 thinking 回传校验 400。
      const flat = asPlainTextMessages(piece);
      const tokens = estimateMessages(flat);
      // 第二段开始把上一段摘要当作既有检查点喂进去：COMPACTION_INSTRUCTION 里明确要求
      // 遇到 <compacted-summary> 时"合并仍成立的事实、丢掉过时的"，而不是照抄。
      const input: Message[] = rolling
        ? [
            {
              role: "user",
              content: [{ type: "text", text: `<compacted-summary>\n${rolling}\n</compacted-summary>` }],
            },
            ...flat,
          ]
        : flat;
      opts.emit?.("compaction/chunk", { chunk: i + 1, total: pieces.length, tokens });
      const text = await opts.summarizeOnce(input, { chunk: i + 1, total: pieces.length, tokens });
      if (!text.trim()) throw new Error(`摘要模型返回空内容（第 ${i + 1}/${pieces.length} 段）`);
      rolling = text.trim();
      chunks++;
    }
    return rolling;
  };

  const result = await compact(session, { keepLast, minShadow: 2, summarize });

  if (!result.compacted) {
    return {
      compacted: false,
      ...(result.reason ? { reason: result.reason } : {}),
      keepLast,
      chunks,
      regions: 0,
      logLengthBefore,
      logLength: session.logLength,
      nodesBefore,
      nodesAfter: session.nodeCount,
    };
  }

  // 系统提示词重建：压缩可能把最新一条 system/message 遮蔽掉，投影会回落到更早的
  // 旧提示词（工具说明可能还是旧的）。自动压缩后 Agent 也会重写一次；这里把最后一次
  // 准入的 system/message 原样追加一条，保证投影头部是正确的那份。
  reAdmitLatestSystemPrompt(session);

  return {
    compacted: true,
    keepLast,
    chunks,
    regions: result.regions,
    shadowed: result.shadowed,
    summaryChars: result.summaryChars,
    tokensBefore: result.tokensBefore,
    tokensAfter: estimateMessages(session.deriveMessages()),
    logLengthBefore,
    logLength: session.logLength,
    nodesBefore,
    nodesAfter: session.nodeCount,
    ...(result.shadowedSeqs ? { shadowedSeqs: result.shadowedSeqs } : {}),
  };
}

/**
 * 把一段消息切成若干"摘要请求装得下"的块。
 *
 * 切点只能落在**消息边界**，而且不能从 tool 结果开始（它的 tool_use 在前一条消息里，
 * 切开会让单次请求里出现孤立的 tool_result，真实 API 会 400）。
 * 单条消息自身就超限时只能单独成块（不切消息内部）。
 */
function splitForSummary(messages: Message[], maxTokens: number): Message[][] {
  if (messages.length === 0) return [];
  if (estimateMessages(messages) <= maxTokens) return [messages];

  const out: Message[][] = [];
  let current: Message[] = [];
  let cost = 0;
  const flush = () => {
    if (current.length === 0) return;
    out.push(current);
    current = [];
    cost = 0;
  };

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const messageTokens = estimateMessages([message]);
    // 安全切点：新块的第一条不能是 tool 结果
    const boundarySafe = message.role !== "tool";
    if (current.length > 0 && cost + messageTokens > maxTokens && boundarySafe) flush();
    current.push(message);
    cost += messageTokens;
  }
  flush();
  return out;
}

function reAdmitLatestSystemPrompt(session: Session): void {
  for (let i = session.log.length - 1; i >= 0; i--) {
    const event = session.log[i]!;
    if (event.type !== "system/message") continue;
    const message = event.data.message as Message | undefined;
    if (!message) return;
    const data: Record<string, unknown> = { message, reason: "manual-compaction-rebuild" };
    if (event.data.sections !== undefined) data.sections = event.data.sections;
    if (event.data.hash !== undefined) data.hash = event.data.hash;
    session.append("system/message", data, { op: "append" });
    return;
  }
}
