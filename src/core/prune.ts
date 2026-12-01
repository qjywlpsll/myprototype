/**
 * 工具结果剪枝（head / middle / tail），对照 DSH `compaction-tool-result-pruner`。
 *
 * 与官方对齐的三件事：
 *
 *  1. **头 4 : 尾 1**（headChars 4096 / tailChars 1024 / threshold 8192）。
 *     工具结果的价值集中在头部（文件开头、命令、路径、结构声明），尾部只留少量（报错）。
 *  2. **上界在配置阶段校验**：`head + marker + tail > threshold` 直接抛错，
 *     而不是运行期偷偷兜住 —— 早失败胜过"永远能跑但剪不到位"。
 *  3. **影子计价协议**：替换之前先写一条 `compaction/prune`，
 *     带上被遮蔽节点的 token 价格。这样只读日志的纯消费者能直接做减法，
 *     不需要维护"每个节点现在多少钱"的状态。
 *
 * 本实现的简化：我们的 content 是纯字符串（官方是 content block 数组，
 * 非 text 块会原样保留在顺序里）。字符按 Unicode 码点切，不切断代理对。
 */

import type { Message } from "../domain/index.ts";
import type { Session } from "./session.ts";

/** 固定占位标记。官方用的是同一句话 —— 固定串比带数字更可预测、更好断言。 */
export const PRUNE_MARKER = "\n\n[... tool result middle pruned ...]\n\n";

/** 一次剪枝的字符预算。 */
export interface PruneConfig {
  /** 超过这个码点数才处理 */
  thresholdChars: number;
  /** 保留头部多少个码点 */
  headChars: number;
  /** 保留尾部多少个码点 */
  tailChars: number;
}

export const PRUNE_DEFAULTS: PruneConfig = {
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
};

/** 按 Unicode 码点计长，不切断代理对。 */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * 校验并冻结配置。
 * 关键断言：头 + 标记 + 尾 必须不超过阈值，否则这条配置永远剪不到阈值以下。
 */
export function resolvePruneConfig(raw: Partial<PruneConfig> = {}): PruneConfig {
  const known = new Set(Object.keys(PRUNE_DEFAULTS));
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) {
      throw new Error(`PruneConfig: 未知配置项 "${key}"（允许: ${[...known].join(", ")}）`);
    }
  }

  const cfg: PruneConfig = {
    thresholdChars: raw.thresholdChars ?? PRUNE_DEFAULTS.thresholdChars,
    headChars: raw.headChars ?? PRUNE_DEFAULTS.headChars,
    tailChars: raw.tailChars ?? PRUNE_DEFAULTS.tailChars,
  };

  assertPositiveInt("thresholdChars", cfg.thresholdChars);
  assertNonNegativeInt("headChars", cfg.headChars);
  assertNonNegativeInt("tailChars", cfg.tailChars);

  const emitted = cfg.headChars + codePointLength(PRUNE_MARKER) + cfg.tailChars;
  if (emitted > cfg.thresholdChars) {
    throw new Error(
      `PruneConfig: headChars + marker + tailChars (${emitted}) 必须 ≤ thresholdChars (${cfg.thresholdChars})，` +
        `否则每次剪枝都剪不到阈值以下`,
    );
  }
  return cfg;
}

function assertPositiveInt(name: string, v: number): void {
  if (!Number.isInteger(v) || v <= 0) throw new Error(`PruneConfig: ${name} (${v}) 必须是正整数`);
}
function assertNonNegativeInt(name: string, v: number): void {
  if (!Number.isInteger(v) || v < 0) throw new Error(`PruneConfig: ${name} (${v}) 必须是非负整数`);
}

/**
 * 把一段超长文本压成 head + 固定标记 + tail。
 * 返回 null 表示不需要处理。
 */
export function pruneContent(
  content: string,
  config: PruneConfig = PRUNE_DEFAULTS,
): { text: string; before: number; after: number } | null {
  const cps = Array.from(content);
  const before = cps.length;
  if (before <= config.thresholdChars) return null;

  const head = cps.slice(0, config.headChars).join("");
  const tail = config.tailChars > 0 ? cps.slice(before - config.tailChars).join("") : "";
  const text = head + PRUNE_MARKER + tail;
  const after = codePointLength(text);

  // 配置校验已保证这一点，但替换前再断言一次：结果必须更小且在阈值内
  if (after > config.thresholdChars || after >= before) {
    throw new Error(`剪枝结果异常：${before} → ${after}（阈值 ${config.thresholdChars}）`);
  }
  return { text, before, after };
}

export interface PruneOptions {
  config?: Partial<PruneConfig>;
  /** 给影子计价用：把一条消息折算成 token。默认用字符启发式。 */
  estimateMessage?: (message: Message) => number;
}

export interface PrunedEntry {
  seq: number;
  newSeq: number;
  callId: string;
  charsBefore: number;
  charsAfter: number;
}

export interface PruneResult {
  pruned: number;
  charsBefore: number;
  charsAfter: number;
  charsRemoved: number;
  details: PrunedEntry[];
}

/**
 * 扫描 surface 上超长的 tool/result 做剪枝。
 *
 * 每条被剪的都配对两条事件：
 *   `compaction/prune`（纯日志，带 shadowedTokenCount）→ `tool/result` + replace
 * 两者紧邻追加，纯消费者可以顺序折叠出"当前总价"，不需要每节点状态。
 */
export function pruneToolResults(session: Session, opts: PruneOptions = {}): PruneResult {
  const config = resolvePruneConfig(opts.config);
  const estimate = opts.estimateMessage ?? ((m: Message) => {
    let n = 0;
    for (const b of m.content) if (b.type === "tool-result") n += Math.ceil(codePointLength(b.content) / 4);
    return n;
  });

  const result: PruneResult = { pruned: 0, charsBefore: 0, charsAfter: 0, charsRemoved: 0, details: [] };

  // 先快照，因为剪枝会改 surface
  for (const seq of [...session.nodes]) {
    const event = session.log[seq];
    if (!event || event.type !== "tool/result") continue;

    const content = String(event.data.content ?? "");
    const pruned = pruneContent(content, config);
    if (!pruned) continue;

    // ① 影子计价：先记下被遮蔽节点值多少
    const original = session.deriveEventMessage(event);
    session.append("compaction/prune", {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: original ? estimate(original) : 0,
      charsBefore: pruned.before,
      charsAfter: pruned.after,
    });

    // ② 再写替换：结构必须原样保留（同 callId、同 isError、同 name）
    const next = session.append(
      "tool/result",
      {
        callId: event.data.callId,
        name: event.data.name,
        content: pruned.text,
        ...(event.data.isError === true ? { isError: true } : {}),
        charsBefore: pruned.before,
        charsAfter: pruned.after,
      },
      { op: "replace", startSeq: seq, endSeq: seq, sourceEventSeqs: [seq] },
    );

    result.pruned++;
    result.charsBefore += pruned.before;
    result.charsAfter += pruned.after;
    result.charsRemoved += pruned.before - pruned.after;
    result.details.push({
      seq,
      newSeq: next.event.seq,
      callId: String(event.data.callId),
      charsBefore: pruned.before,
      charsAfter: pruned.after,
    });
  }

  return result;
}

/** 统计 surface 上 tool/result 占了多大（给观测用）。 */
export function toolResultFootprint(messages: Message[]): { chars: number; count: number } {
  let chars = 0;
  let count = 0;
  for (const m of messages) {
    if (m.role !== "tool") continue;
    for (const b of m.content) {
      if (b.type !== "tool-result") continue;
      count++;
      chars += codePointLength(b.content);
    }
  }
  return { chars, count };
}
