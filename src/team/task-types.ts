/**
 * 团队任务模型：**任务是一切调度的最小单位**。
 *
 * 设计对齐 2025–2026 主流（见 research/mod-plan/06-scheduler-survey.md）：
 *   - 字段/状态尽量贴 A2A Task（id/contextId/status/artifacts/statusMessage），
 *     以后要跟外部 agent 互通时只差一层协议绑定；
 *   - 但保留本项目的需要：acceptance（验收标准）、writeScopes（写域）、dependencies、
 *     evidence（证据）、attempts/lease（派发可靠性）——这些是内部质量闭环，不进 A2A 字段。
 *
 * 状态机：
 *
 *   pending ──claim──> working ──ack──> completed
 *      ▲                 │  │
 *      │                 │  └──fail(retryable)──> pending（attempts+1）
 *      └──requeue────────┘  └──fail(不可重试)/超上限──> failed ──> dead
 *      │
 *      └──cancel──> canceled        （waiting_human 预留给"需要人拍板"）
 *
 * 关键约束：**claim 是 CAS**（带 revision），并发只有一个赢家；ack 要 token + revision，
 * 旧 token 不能把新租约的任务标完成。
 */

export type TaskStatus =
  | "pending"
  | "claimed"
  | "working"
  | "waiting_human"
  | "review"
  | "completed"
  | "failed"
  | "canceled"
  | "dead";

export type TaskEvidenceKind = "file" | "command" | "url" | "note";

export interface TaskEvidence {
  kind: TaskEvidenceKind;
  /** 文件路径:行号 / 命令 / URL / 一句话 */
  ref: string;
  note?: string;
  at: string;
  by: string;
}

export interface TaskLease {
  owner: string;
  /** 每次派发生成一个新 token；旧的 token 一律失效 */
  token: string;
  until: string;
  claimedAt: string;
}

export type TaskPriority = 0 | 1 | 2 | 3;

export interface TeamTask {
  id: string;
  /** 同一 context 下的任务聚合（A2A 语义）：v1 先用 lead/会话 id */
  contextId: string;
  revision: number;
  title: string;
  /** 自包含任务书：目标/输入/边界（leader 写，worker 不需要看别的） */
  description: string;
  /** 验收标准：每条都要可判定；完成时逐条给证据 */
  acceptance: string[];
  status: TaskStatus;
  /** 实际执行者（员工 slug）；claimed/working/completed 时存在 */
  owner?: string;
  ownerName?: string;
  /** leader 指派的期望执行者（可能暂时离线） */
  assignee?: string;
  /** 无 assignee 时按角色/标签匹配 */
  role?: string;
  tags: string[];
  priority: TaskPriority;
  dependencies: string[];
  writeScopes: string[];
  lease?: TaskLease;
  attempts: number;
  maxAttempts: number;
  /**
   * true = 员工 ack 后进入 review，必须 leader 用 task_verify 验收通过才算 completed。
   * 下游任务只认 completed，所以 review 期间依赖仍然阻塞。
   */
  verify: boolean;
  /** 可选：验收人（员工 slug）；v1 只用于显示，实际验收由 leader 执行 */
  reviewer?: string;
  /** 这一任务累计消耗的 token（员工每轮结束后由宿主记账） */
  tokensUsed: number;
  /** 可选：token 预算（超了会告警，不硬中断；派发消息里会提示员工） */
  tokenBudget?: number;
  evidence: TaskEvidence[];
  /** 执行者的一句话结果 */
  result?: string;
  lastError?: string;
  progress: Array<{ at: string; note: string; by: string }>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface CreateTaskInput {
  title: string;
  description: string;
  acceptance: string[];
  assignee?: string;
  role?: string;
  tags?: string[];
  priority?: TaskPriority;
  dependencies?: string[];
  writeScopes?: string[];
  maxAttempts?: number;
  verify?: boolean;
  reviewer?: string;
  tokenBudget?: number;
  createdBy?: string;
  contextId?: string;
}

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["completed", "canceled", "failed", "dead"];
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["pending", "claimed", "working", "waiting_human", "review"];

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}
