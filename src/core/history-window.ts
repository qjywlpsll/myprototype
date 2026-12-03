/**
 * Web 历史窗口：把"整份日志"裁成"够看的最近 N 轮"。
 *
 * ============================================================================
 * 为什么需要它：日志是无界的，页面渲染是有界的
 * ============================================================================
 *
 * 实测一个真实会话（s_mx79b6syl0aj7，2026-12-03）：
 *
 *   1298 个事件 · 1.55 MB · 但只有 12 轮
 *   tool/result       517 KB (32.7%)
 *   runtime/context   477 KB (30.2%)   ← 回放里完全是 break 跳过，纯浪费
 *   assistant/message 419 KB (26.5%)
 *   system/message    126 KB (8.0%)    ← 回放也是 break，而且每轮结束都会再落一条
 *
 * 前端 `replayHistory()` 原来每 append 一个节点就滚动到底（读 `scrollHeight` 会
 * 强制同步布局），900 个事件时 LayoutDuration 实测 14.8s、整页卡 15.8s。
 * 前端已经改成"先攒 fragment、收尾一次性入 DOM 只滚一次"；这个模块再负责把
 * **发给页面的那一份**裁到有界。两边合起来，大会话打开从 15.8s 降到 ~1s。
 * 但**日志本身没有任何问题** —— 它是真源，必须完整。
 *
 * 所以问题不在"存得太多"，而在"一次全发过去"。这个模块只做一件事：
 * 在**发给页面之前**裁一刀，日志文件一个字节都不动。
 *
 * ============================================================================
 * 两条闸门，缺一不可
 * ============================================================================
 *
 * 只按"轮"裁是不够的：上面那个例子 12 轮 < 15 轮，一裁都不裁，照样 1.55 MB。
 * 所以要加一道**事件数安全阀** —— 单轮里塞了数百个工具调用时，按轮切救不了你
 * （那个会话里有一轮就占了 455 个事件）。
 *
 *   闸门 1：最多保留最近 maxTurns 轮（默认 15）
 *   闸门 2：保留的事件最多 maxEvents 条（默认 500），超了从最老的轮开始丢
 *
 * 裁完一定**对齐到轮边界**：不从一个 turn 的中间开始，否则页面开头会是一批
 * 没有提问的工具卡片。
 *
 * ============================================================================
 * 这是纯函数（没有 IO、没有副作用），所以能直接被测试覆盖
 * ============================================================================
 */

import type { SessionEvent } from "./session.ts";

/** 默认保留最近多少轮。 */
export const HISTORY_MAX_TURNS = 15;
/**
 * 默认保留最多多少事件（单轮里工具调用极多时的安全阀）。
 *
 * 定 500 的依据：900 个事件即便前端批量挂载，单次布局也要 ~0.5s；
 * 500 以内实测整页 < 1s 打开。超了就从最老的整轮开始丢（提示条会说明）。
 */
export const HISTORY_MAX_EVENTS = 500;

/**
 * 回放时**完全不用**的事件类型：前端 `replayHistory()` 对它们是 break。
 *
 * 剔除它们不改变任何可见内容，却能省下巨大的体积（实测 runtime/context 占 29%）。
 * 注意：这里只影响**发给页面的那一份**；日志里它们原样保留（审计需要）。
 */
const REPLAY_IGNORED = new Set([
  "runtime/context",
  "context/preamble",
  "assistant/attempt",
  "llm/retry",
  "llm/retry-started",
  "sandbox/escalation",
  "developer/message",
  // 系统提示词：前端 replayHistory 对它直接 break（只显示会话内容），
  // 而且每一轮结束都会再落一条新的 system/message —— 大会话里能占上百 KB。
  "system/message",
]);

export interface HistoryWindowOptions {
  /** 最多保留最近多少轮（默认 15）。 */
  maxTurns?: number;
  /** 最多保留多少事件（默认 1500）。 */
  maxEvents?: number;
  /** 是否剔除回放不渲染的事件（默认 true）。传 false 可拿到原始序列。 */
  dropInvisible?: boolean;
}

export interface HistoryWindowResult {
  /** 裁剪后的事件（按原顺序，已对齐到轮边界） */
  events: SessionEvent[];
  /** 是否发生了裁剪（前端据此显示提示条） */
  truncated: boolean;
  /** 会话总轮数 */
  totalTurns: number;
  /** 实际保留的轮数 */
  keptTurns: number;
  /** 原始事件数 */
  totalEvents: number;
  /** 被丢弃的事件数（含不可见事件） */
  droppedEvents: number;
  /** 保留内容的起始 seq（前端/日志用来说明"从哪开始"） */
  firstSeq: number;
  /** 因为哪条闸门裁的：turns = 轮数超限，events = 事件数超限；未裁则 undefined */
  reason?: "turns" | "events";
}

/** 取事件的 seq（日志事件的 seq 是数字；坏数据当作不参与）。 */
function seqOf(event: SessionEvent): number {
  return typeof event.seq === "number" ? event.seq : -1;
}

/**
 * 把日志裁成"够看的最近一段"。
 *
 * **永不抛异常**：输入怪异（空、缺 seq）时退化成"原样返回 + truncated=false"。
 * 这个函数跑在 HTTP 请求路径上，它抛异常等于页面白屏。
 */
export function windowSessionHistory(
  events: readonly SessionEvent[],
  opts: HistoryWindowOptions = {},
): HistoryWindowResult {
  const totalEvents = events.length;
  const maxTurns = Math.max(1, opts.maxTurns ?? HISTORY_MAX_TURNS);
  const maxEvents = Math.max(1, opts.maxEvents ?? HISTORY_MAX_EVENTS);
  const dropInvisible = opts.dropInvisible !== false;

  // 输入为空：直接给出一个形状正确的空结果
  if (totalEvents === 0) {
    return {
      events: [],
      truncated: false,
      totalTurns: 0,
      keptTurns: 0,
      totalEvents: 0,
      droppedEvents: 0,
      firstSeq: 0,
    };
  }

  // ① 先按"回放是否需要"过滤（这一步不影响截断逻辑，只是减少传输）
  const visible = dropInvisible ? events.filter((e) => !REPLAY_IGNORED.has(e.type)) : [...events];

  // ② 找出所有轮的起点
  const turnStarts: number[] = [];
  for (const e of visible) if (e.type === "turn/start") turnStarts.push(seqOf(e));
  const totalTurns = turnStarts.length;

  /**
   * 先按轮分组：每一轮的起点下标。**裁剪永远整轮丢**，绝不从轮中间切。
   *
   * 为什么不切开：一轮 = 一次"运行"（一次提问 + 它引发的一连串工具调用）。
   * 从中间切开，页面开头会是一批没有提问、没有结论的孤立工具卡片 —— 比卡顿更糟。
   */
  const turnIndexes: number[] = [];
  for (let i = 0; i < visible.length; i++) if (visible[i].type === "turn/start") turnIndexes.push(i);

  // 第一个 turn/start 之前的"会话头部"（session/created、system/message 等）：
  // 它不含轮内容，但能让页面有正确的初始状态，所以**总是保留**。
  /** 从第几个轮起点开始保留（turnIndexes 的下标）；0 = 全部保留。 */
  let keepFromTurn = 0;

  // 闸门 1：轮数超限 → 只留最近 maxTurns 轮
  if (totalTurns > maxTurns) keepFromTurn = totalTurns - maxTurns;

  // 闸门 2：事件数安全阀 → 继续整轮地丢，直到达标
  //   「整轮丢」意味着单轮本身超限时无法再压 —— 那种情况下宁可保留这一轮
  //   （用户至少能看到完整的一轮），也不切开它。
  if (keepFromTurn < turnIndexes.length) {
    let startIdx = turnIndexes[keepFromTurn];
    while (keepFromTurn < turnIndexes.length - 1 && visible.length - startIdx > maxEvents) {
      keepFromTurn += 1;
      startIdx = turnIndexes[keepFromTurn];
    }
  }

  // keepFromTurn === 0 表示"一轮都不丢"，此时 cutIndex 必须是 0，
  // 否则会把会话头部（session/created）切掉，页面初始状态就错了。
  const cutIndex = keepFromTurn > 0 && keepFromTurn < turnIndexes.length ? turnIndexes[keepFromTurn] : 0;
  const kept = cutIndex > 0 ? visible.slice(cutIndex) : visible;
  const keptTurns = kept.filter((e) => e.type === "turn/start").length;
  const droppedEvents = totalEvents - kept.length;

  // 到底哪条闸门起的作用：优先报"轮数"，因为那是用户指定的口径
  let reason: "turns" | "events" | undefined;
  if (cutIndex > 0) reason = totalTurns > maxTurns ? "turns" : "events";

  return {
    events: kept,
    // truncated 只表示"因窗口限制丢了可见内容"；
    // 单纯剔除不可见事件（runtime/context 等）不算截断，不该让前端报"已截断"。
    truncated: cutIndex > 0,
    totalTurns,
    keptTurns,
    totalEvents,
    droppedEvents,
    firstSeq: kept.length > 0 ? seqOf(kept[0]) : 0,
    ...(reason ? { reason } : {}),
  };
}
