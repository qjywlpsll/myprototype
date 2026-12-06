/**
 * 触发事件模型（阶段 A：把"谁叫醒 AI"变成可审计的持久事件）。
 *
 * 设计来自 2025–2026 主流（见 research/mod-plan/07-proactive-triggers.md）：
 *   - 触发器不直接调模型，只产出一条**持久事件**；
 *   - 事件带 dedupeKey（幂等）+ source（可审计）；
 *   - 由路由层用**便宜规则**判断"值不值得做成任务"，不命中就 ignored + 原因；
 *   - 命中后写进 TaskStore，交给既有 Dispatcher 叫醒员工。
 */

export type TriggerSource =
  | "inbox"
  | "webhook"
  | "timer"
  | "schedule"
  | "task"
  | "state"
  | "agent";

export type TriggerKind = "new-item" | "changed" | "due" | "stalled" | "completed" | "manual";

export type TriggerStatus = "new" | "routed" | "ignored" | "failed";

export interface TriggerEvent {
  id: string;
  source: TriggerSource;
  kind: TriggerKind;
  /** 幂等键：同一内容/同一外部事件只处理一次 */
  dedupeKey: string;
  /** 原始负载（JSON 或文本；超大内容由生产者截断） */
  payload: unknown;
  receivedAt: string;
  updatedAt: string;
  status: TriggerStatus;
  /** ignored/failed 的原因；routed 时为空 */
  reason?: string;
  /** routed 后对应的任务 id */
  taskId?: string;
}

export interface TriggerIngest {
  source: TriggerSource;
  kind: TriggerKind;
  dedupeKey: string;
  payload: unknown;
}

/** 定时生产者（阶段 A 的"定时器"）：到点产出一条 TriggerEvent，而不是直接投模型。 */
export interface TriggerTimer {
  id: string;
  title: string;
  /** 任务书（与 task_create 同字段；到点后原样转成任务） */
  spec: {
    title: string;
    description: string;
    acceptance: string[];
    assignee?: string;
    role?: string;
    tags?: string[];
    priority?: 0 | 1 | 2 | 3;
    writeScopes?: string[];
    verify?: boolean;
    tokenBudget?: number;
    maxAttempts?: number;
  };
  /** 周期触发（毫秒）；与 at 二选一 */
  everyMs?: number;
  /** 一次性触发（ISO 时间）；与 everyMs 二选一 */
  at?: string;
  enabled: boolean;
  /** 下一次到期时间（ISO） */
  nextAt: string;
  firedCount: number;
  createdAt: string;
  lastFiredAt?: string;
}
