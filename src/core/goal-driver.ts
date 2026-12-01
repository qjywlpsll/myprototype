/**
 * goal round driver（阶段 2 · 2.3）：与状态解耦的**续行调度器**。
 *
 * 对齐 DSH `goal-round-driver` 的关键语义：
 *   - 只有在 agent **空闲**时启动下一轮（我们这里就是上一轮 run 已返回）；
 *   - **续行武装是进程本地状态**：新进程/恢复会话默认不武装，必须显式 resume；
 *     这样"重启后 agent 不会自己复活工作"；
 *   - 轮次上限属于 goal（`maxGoalRounds`），耗尽时落 `round-limit` blocker；
 *   - 完成/暂停/阻塞/取消/错误都停止续行；
 *   - 每轮以**独立 user 消息**（source=goal）进入历史，方便审计与计数。
 */

import type { ImageMeta, TurnEndReason } from "../domain/index.ts";
import type { Session } from "./session.ts";
import {
  appendGoalChange,
  deriveGoal,
  readGoal,
  type GoalSnapshot,
} from "./goal.ts";

/** Agent 在这条链路上需要的最小接口（便于测试替身）。 */
export interface GoalDriverAgent {
  run(input: string, options?: { images?: ImageMeta[]; source?: string }): Promise<TurnEndReason>;
}

/**
 * 进程本地的"续行武装"表。
 *
 * 为什么要进程本地而不持久化：DSH 的设计是"持久状态"与"续行权限"分离——
 * 磁盘上的 goal 可以还是 active，但**重启后不自动继续**，必须有人显式 resume。
 * 否则一次重启就可能让 agent 在用户不知情时继续花钱跑。
 */
export class GoalRuntime {
  private readonly armedGoals = new Set<string>();

  arm(goalId: string): void {
    this.armedGoals.add(goalId);
  }

  disarm(goalId: string): void {
    this.armedGoals.delete(goalId);
  }

  isArmed(goalId: string): boolean {
    return this.armedGoals.has(goalId);
  }

  /** 清掉所有武装（进程退出/运行结束时可调用，便于测试与资源收尾）。 */
  clear(): void {
    this.armedGoals.clear();
  }
}

export interface GoalDriverOptions {
  /** 每轮循环的硬上限（防止 driver 自身死循环；goal 自己的 maxGoalRounds 才是语义上限） */
  safetyFactor?: number;
  /** 事件出口（CLI/Web 展示续行） */
  emit?: (type: string, data: Record<string, unknown>) => void;
  /** 每轮之间是否继续的额外守卫（例如用户中止信号） */
  shouldContinue?: () => boolean;
  /**
   * 单次运行最多自动续行几轮（**花费保护**）。
   * goal 自己的 maxGoalRounds 是语义上限（可能 256）；一次 CLI/Web 运行不该因此烧掉几百轮。
   */
  maxRoundsPerRun?: number;
  /** 只作用于**首轮**（人类提示）的选项：图片等；续行轮不带图 */
  firstOptions?: { images?: ImageMeta[]; source?: string };
}

export interface GoalDriveResult {
  /** 最后一轮的结束原因 */
  reason: TurnEndReason;
  /** 除了首轮之外，driver 真正启动的续行轮数 */
  goalRounds: number;
  /** 结束续行的原因（便于测试/观测） */
  stopped: "no-goal" | "not-active" | "disarmed" | "round-limit" | "turn-ended" | "aborted" | "guard" | "run-cap";
}

/** `<goal_round>` 续行提示词（对齐 DSH：JSON 引用目标 + 轮次 + 工作指令）。 */
export function goalRoundPrompt(goal: GoalSnapshot, round: number): string {
  return [
    `<goal_round>`,
    `这是目标自动续行第 ${round}/${goal.maxGoalRounds} 轮。`,
    // 注意：这里**不能**带 revision —— 这一轮被接纳时 roundsStarted 会自增、revision 也随之改变，
    // 写死的 revision 一进入轮次就过期了（实测踩过：complete 报 GOAL_STALE_REVISION）。
    `目标（JSON）：${JSON.stringify({ id: goal.id, objective: goal.objective, roundsStarted: goal.roundsStarted, maxGoalRounds: goal.maxGoalRounds })}`,
    `以**当前工作区、已有的工具结果和持久状态**为准继续推进；不要重复已经完成的工作，也不要重新做计划。`,
    `如果要改目标状态（complete/blocked）：**先调用 get_goal 拿最新的 revision**，再用它调用 update_goal。`,
    `如果确实无法推进：调用 update_goal(action="blocked", blocked_reason="具体原因")，不要假装完成。`,
    `如果还需要更多轮：直接继续做，不要输出长篇解释。`,
    `</goal_round>`,
  ].join("\n");
}

/**
 * 驱动一个目标跑到底：先跑人类的首轮提示，然后在满足条件时自动续行。
 *
 * 停止条件（任何一个成立）：
 *   1. 没有 goal / phase 不是 active；
 *   2. 续行未武装（进程本地）；
 *   3. 上一轮不是正常结束（error / aborted / max-tokens / blocked）；
 *   4. goal 的轮次上限用尽（落 round-limit blocker 后停）；
 *   5. 外部守卫（用户中止）或安全上限。
 */
export async function driveToGoal(
  agent: GoalDriverAgent,
  session: Session,
  runtime: GoalRuntime,
  prompt: string,
  options: GoalDriverOptions = {},
): Promise<GoalDriveResult> {
  let reason = await agent.run(prompt, options.firstOptions ?? {});
  let goalRounds = 0;

  for (;;) {
    if (options.shouldContinue && !options.shouldContinue()) {
      return { reason, goalRounds, stopped: "guard" };
    }
    if (reason.kind === "aborted") return { reason, goalRounds, stopped: "aborted" };

    const goal = readGoal(session.log);
    if (!goal) return { reason, goalRounds, stopped: "no-goal" };
    if (goal.phase !== "active") return { reason, goalRounds, stopped: "not-active" };
    if (!runtime.isArmed(goal.id)) return { reason, goalRounds, stopped: "disarmed" };
    if (reason.kind !== "completed") return { reason, goalRounds, stopped: "turn-ended" };

    const runCap = options.maxRoundsPerRun ?? 8;
    if (goalRounds >= runCap) {
      // 不标 blocked：目标仍然 active，只是这次运行不再继续（用户下次可以再来）。
      return { reason, goalRounds, stopped: "run-cap" };
    }

    if (goal.roundsStarted >= goal.maxGoalRounds) {
      // 上限用尽：不对模型说"你继续"，直接记 blocker（和 DSH 的 round-limit 同义）。
      const blocked = deriveGoal(goal, { phase: "blocked", blockedReason: "round-limit" });
      appendGoalChange(session, blocked);
      runtime.disarm(goal.id);
      options.emit?.("goal/blocked", { goalId: goal.id, reason: "round-limit", rounds: goal.roundsStarted });
      return { reason, goalRounds, stopped: "round-limit" };
    }

    const round = goal.roundsStarted + 1;
    options.emit?.("goal/round", { goalId: goal.id, round, max: goal.maxGoalRounds, objective: goal.objective });
    reason = await agent.run(goalRoundPrompt(goal, round), { source: "goal" });
    goalRounds++;

    const safety = options.safetyFactor ?? 2;
    if (goalRounds > goal.maxGoalRounds * safety + 1) {
      return { reason, goalRounds, stopped: "guard" };
    }
  }
}
