/**
 * goal（阶段 2 · 2.3）：**持久完成目标** —— 跨轮次、跨重启不丢的"什么算做完"。
 *
 * ============================================================================
 * 一、为什么 todo 不够（官方先读的结论）
 * ============================================================================
 *
 * DSH 的 `todo` 是**一轮工作的计划**：`turn/start` 时投影清空，阶段 2.1 已经学到。
 * 而"修完所有失败的测试""完成一次迁移"这类目标横跨很多轮，需要：
 *   - 目标本身**跨轮/跨重启存活**（压缩也不能扭曲语义）；
 *   - 有明确的**完成判定**（否则模型"答完"就结束）；
 *   - （可选）**自动续行**（一轮没做完，自动再给一轮机会）。
 *
 * DSH 的答案拆成三个包：`goal`（状态，事件溯源 + CAS）、`tool-goal`（模型工具）、
 * `goal-round-driver`（续行调度，与状态解耦）；`command-goal` 是给人用的 `/goal`。
 *
 * Claude Code **没有 goal 系统**：最接近的是 TodoWrite（进度）、批准后的 plan 文件、
 * 以及 SessionMemory/CLAUDE.md（记住"用户的目标"）；续行完全由人驱动（用户说"继续"）。
 *
 * ============================================================================
 * 二、我们的取舍（单用户范围）
 * ============================================================================
 *
 * 保留 DSH 的骨架：
 *   - 每会话**至多一个当前 goal**；事件 `goal/change` 携带**完整快照**（事件溯源）；
 *   - **CAS 更新**：改目标必须带 `{id, revision}`，旧 revision 明确拒绝（不静默覆盖）；
 *   - phase：active / paused / blocked / complete（+ clear 写 null 墓碑）；
 *   - `roundsStarted / maxGoalRounds` 记录续行进度，上限耗尽记 `round-limit` blocker；
 *   - **续行武装是进程本地状态**：新进程/恢复会话默认不武装，必须显式 `resume`。
 *
 * 简化掉（文档里记为差异）：
 *   - 不做 DSH 的严格回放校验（时间戳单调、revision 连续、逐条 decode 错误）；
 *   - 不做 `/goal` 命令（用工具 + UI 卡片代替）；
 *   - 不区分"subagent 不能创建目标"的完整权限矩阵，只保留"自动 goal 轮不能创建/编辑/暂停/恢复"；
 *   - `complete` 要求写一句 `summary`（我们的增强：对抗"自说自话完成"）。
 */

import type { Session } from "./session.ts";

export type GoalPhase = "active" | "paused" | "blocked" | "complete";

export interface GoalSnapshot {
  /** 稳定 id（创建时生成） */
  id: string;
  /** 每次变更 +1；CAS 用 */
  revision: number;
  /** 要达成什么（一句话，可独立理解） */
  objective: string;
  phase: GoalPhase;
  /** 已开始的自动续行轮数（只由 system 计入） */
  roundsStarted: number;
  /** 续行上限 */
  maxGoalRounds: number;
  /** phase=blocked 时的稳定代码（如 round-limit / model-reported） */
  blockedReason?: string;
  /** phase=complete 时的完成依据（模型写的一句话） */
  summary?: string;
  createdAt: string;
  updatedAt: string;
}

/** 读日志折叠出"当前 goal"：最近一次 `goal/change`；清空（goal:null）→ null。 */
export function readGoal(events: ReadonlyArray<{ type: string; data?: Record<string, unknown> }>): GoalSnapshot | null {
  let result: GoalSnapshot | null = null;
  for (const event of events) {
    if (event.type !== "goal/change") continue;
    const raw = event.data?.goal;
    if (raw === null || raw === undefined) {
      result = null;
      continue;
    }
    if (typeof raw === "object") {
      const candidate = raw as GoalSnapshot;
      if (typeof candidate.id === "string" && typeof candidate.revision === "number" && typeof candidate.objective === "string") {
        result = candidate;
      }
    }
  }
  return result;
}

/** 当前轮次是谁发起的：`human`（用户输入）/ `goal`（自动续行）/ `unknown`。 */
export function currentRoundOrigin(
  events: ReadonlyArray<{ type: string; data?: Record<string, unknown> }>,
): "human" | "goal" | "unknown" {
  let origin: "human" | "goal" | "unknown" = "unknown";
  for (const event of events) {
    if (event.type === "turn/start") {
      origin = "unknown"; // 新轮次重置
    } else if (event.type === "user/message") {
      const source = typeof event.data?.source === "string" ? event.data.source : "";
      if (source === "goal") origin = "goal";
      else if (origin === "unknown") origin = "human";
    }
  }
  return origin;
}

export const PHASE_LABEL: Record<GoalPhase, string> = {
  active: "进行中",
  paused: "已暂停",
  blocked: "受阻",
  complete: "已完成",
};

/**
 * 运行时上下文里的 goal 投影（有上限）。
 *
 * 为什么每步注入：goal 的全部意义就是**抗压缩** —— 目标语义不能被摘要扭曲，
 * 所以它必须像 todo 一样从日志重算、从运行时上下文进入模型视野。
 */
export function projectGoal(goal: GoalSnapshot | null): string | null {
  if (!goal) return null;
  const lines = [
    `当前目标（来自日志的持久状态，phase=${goal.phase}）：${goal.objective}`,
    `- 状态：${PHASE_LABEL[goal.phase]}；自动续行轮次：${goal.roundsStarted}/${goal.maxGoalRounds}` +
      (goal.blockedReason ? `；受阻原因：${goal.blockedReason}` : ""),
  ];
  if (goal.phase === "active") {
    lines.push(
      `- 做完之前不要宣布结束：完成了就调用 update_goal(action="complete", summary="依据")；` +
        `确实做不动就 blocked 并写清原因；用户没有明确要求时不要改目标。`,
    );
  } else if (goal.phase === "complete") {
    if (goal.summary) lines.push(`- 完成依据：${goal.summary}`);
  } else if (goal.phase === "blocked") {
    lines.push(`- 目标受阻，等用户处理；不要假装已完成。`);
  } else if (goal.phase === "paused") {
    lines.push(`- 目标已暂停，等用户恢复；不要自行继续。`);
  }
  let text = lines.join("\n");
  if (text.length > 800) text = `${text.slice(0, 800)}…（目标投影已截断）`;
  return text;
}

/** ===== 错误码（工具层翻译成人话） ===== */

export type GoalErrorCode =
  | "GOAL_NOT_FOUND"
  | "GOAL_STALE_REVISION"
  | "GOAL_ALREADY_EXISTS"
  | "GOAL_HUMAN_REQUIRED"
  | "GOAL_INVALID"
  | "GOAL_BLOCKED_TOO_EARLY";

export class GoalError extends Error {
  readonly code: GoalErrorCode;
  constructor(code: GoalErrorCode, message: string) {
    super(message);
    this.name = "GoalError";
    this.code = code;
  }
}

export function validateObjective(value: unknown): string {
  const objective = String(value ?? "").trim();
  if (objective.length === 0) throw new GoalError("GOAL_INVALID", "objective 不能为空");
  if (objective.length > 500) throw new GoalError("GOAL_INVALID", "objective 太长（上限 500 字符）");
  return objective;
}

export function validateMaxRounds(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 10_000) {
    throw new GoalError("GOAL_INVALID", "max_goal_rounds 必须是 1..10000 的整数");
  }
  return n;
}

/** 生成一个 goal id（和项目其它 id 一样：前缀 + 时间 + 随机）。 */
export function newGoalId(): string {
  return `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 把新快照写进日志（**唯一写入口**：每次 revision+1）。 */
export function appendGoalChange(session: Session, next: GoalSnapshot | null): void {
  session.append("goal/change", { goal: next });
}

/** 从旧快照派生新快照（revision+1、updatedAt 更新）。 */
export function deriveGoal(previous: GoalSnapshot, patch: Partial<GoalSnapshot>, now = new Date()): GoalSnapshot {
  return {
    ...previous,
    ...patch,
    id: previous.id,
    revision: previous.revision + 1,
    createdAt: previous.createdAt,
    updatedAt: now.toISOString(),
  };
}

/** 视图（给工具返回；和 DSH 的紧凑 JSON 对齐）。 */
export function goalView(goal: GoalSnapshot | null, armed: boolean) {
  if (!goal) return { goal: null, activation: armed ? "armed" : "disarmed" } as const;
  return {
    goal: {
      id: goal.id,
      revision: goal.revision,
      objective: goal.objective,
      phase: goal.phase,
      roundsStarted: goal.roundsStarted,
      maxGoalRounds: goal.maxGoalRounds,
      ...(goal.blockedReason ? { blockedReason: goal.blockedReason } : {}),
      ...(goal.summary ? { summary: goal.summary } : {}),
    },
    activation: armed ? "armed" : "disarmed",
  };
}
