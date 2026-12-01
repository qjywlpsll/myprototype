/**
 * goal 工具（阶段 2 · 2.3）：`get_goal` / `create_goal` / `update_goal`。
 *
 * 形状对齐 DSH `tool-goal`：
 *   - 三个工具返回同一种**紧凑 JSON**（goal + activation），模型据此拿 `{id, revision}` 做 CAS；
 *   - `update_goal` 必须带精确的 id + revision（陈旧视图明确拒绝，不静默覆盖）；
 *   - create/edit/pause/resume 需要**人类发起**的轮次（自动 goal 轮不能自己改目标）；
 *   - complete 允许自动轮（否则目标永远完不成），但要写 `summary` 作为完成依据；
 *   - blocked 在自动轮需要先跑够 `blockedAfterRounds` 轮（防止一遇到困难就放弃）。
 */

import type { Session } from "../core/session.ts";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import {
  GoalError,
  appendGoalChange,
  currentRoundOrigin,
  deriveGoal,
  goalView,
  newGoalId,
  readGoal,
  validateMaxRounds,
  validateObjective,
  type GoalSnapshot,
} from "../core/goal.ts";
import type { GoalRuntime } from "../core/goal-driver.ts";
import type { Emit, Tool, ToolOutcome } from "../domain/index.ts";

export interface GoalToolOptions {
  runtime: GoalRuntime;
  defaultMaxRounds?: number;
  blockedAfterRounds?: number;
  emit?: Emit;
}

const ACTIONS = ["edit", "pause", "resume", "complete", "blocked", "clear"] as const;
type Action = (typeof ACTIONS)[number];

function invalid(err: unknown): ToolOutcome {
  if (err instanceof GoalError) {
    return { content: `错误（${err.code}）：${err.message}`, isError: true };
  }
  throw err;
}

function requireHuman(session: Session, action: string): void {
  if ((session.meta.depth ?? 0) > 0) {
    throw new GoalError("GOAL_HUMAN_REQUIRED", `子代理会话不能 ${action}：目标属于主会话（DSH 同义）`);
  }
  if (currentRoundOrigin(session.log) === "goal") {
    throw new GoalError(
      "GOAL_HUMAN_REQUIRED",
      `${action} 需要人类发起的轮次；自动续行轮里不能改目标/暂停/恢复（可以 complete 或 blocked）`,
    );
  }
}

/** 三个工具共用一份提示词段落。 */
const PROMPT_SECTION = `关于持久目标（goal）：
- **todo 是一轮工作的计划**；**goal 是跨轮的"什么算做完"**。多轮才能完成、且失败会白做的任务，才建 goal；单轮能做完的不要建。
- 创建：用户明确要求长期目标时调用 create_goal(objective=...)。每个会话同时只有一个 goal；没完成前不能建第二个。
- 推进：每轮开始先 get_goal 看当前目标与 phase。目标未完成时不要宣布结束。
- 完成：确实做完后调用 update_goal(action="complete", summary="一句话完成依据")；证据要能被验证。
- 受阻：真的做不动才 update_goal(action="blocked", blocked_reason="...")，不要拿它当偷懒出口（自动轮里要跑够轮数才被接受）。
- 改目标/暂停/恢复/清空必须由**用户发起**；自动续行轮里只能 complete 或 blocked。
- 目标状态在**日志**里、每步都会投影进你的上下文，所以压缩后也不会丢。`;

function viewOutcome(session: Session, runtime: GoalRuntime): ToolOutcome {
  const goal = readGoal(session.log);
  return { content: JSON.stringify(goalView(goal, goal ? runtime.isArmed(goal.id) : false)) };
}

export function createGoalTools(session: Session, options: GoalToolOptions): Tool[] {
  const defaultMaxRounds = options.defaultMaxRounds ?? 256;
  const blockedAfterRounds = options.blockedAfterRounds ?? 3;

  const getGoal: Tool = {
    name: "get_goal",
    description: "读取当前持久目标（没有则为 null），拿到 id 与 revision 后再用 update_goal 修改。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: { order: SECTION_ORDERS.TOOL_GOAL, render: () => PROMPT_SECTION },
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    async run(): Promise<ToolOutcome> {
      return viewOutcome(session, options.runtime);
    },
  };

  const createGoal: Tool = {
    name: "create_goal",
    description:
      "创建一个跨轮的持久目标（objective 写一句可独立理解的完成条件）。" +
      "只在用户明确要求长期目标、或任务显然需要多轮且中途不能丢语义时使用；单轮任务不要用。",
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        objective: { type: "string", description: "要达成什么：一句可验证的话" },
        max_goal_rounds: { type: "integer", description: `自动续行上限（默认 ${defaultMaxRounds}）` },
      },
      required: ["objective"],
    },
    async run(input): Promise<ToolOutcome> {
      try {
        requireHuman(session, "create_goal");
        const previous = readGoal(session.log);
        if (previous && previous.phase !== "complete") {
          throw new GoalError(
            "GOAL_ALREADY_EXISTS",
            `已有未完成的 goal（${previous.id}，phase=${previous.phase}）；先完成/暂停/清空它，或 edit 它`,
          );
        }
        const objective = validateObjective(input.objective);
        const maxGoalRounds = validateMaxRounds(input.max_goal_rounds, defaultMaxRounds);
        const now = new Date().toISOString();
        const goal: GoalSnapshot = {
          id: newGoalId(),
          revision: 1,
          objective,
          phase: "active",
          roundsStarted: 0,
          maxGoalRounds,
          createdAt: now,
          updatedAt: now,
        };
        appendGoalChange(session, goal);
        options.runtime.arm(goal.id); // 人类发起的创建 → 武装续行（DSH 同义）
        options.emit?.("goal/change", { goal, activation: "armed" });
        return { content: JSON.stringify(goalView(goal, true)) };
      } catch (err) {
        return invalid(err);
      }
    },
  };

  const updateGoal: Tool = {
    name: "update_goal",
    description:
      "更新当前持久目标：edit（改目标/轮次上限）、pause、resume、complete（完成，必须给 summary）、" +
      "blocked（受阻，必须给 blocked_reason）、clear（清空）。" +
      "必须带 get_goal 拿到的精确 goal_id 与 revision；revision 过期会被拒绝。",
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        goal_id: { type: "string", description: "当前 goal 的 id" },
        revision: { type: "integer", description: "当前 goal 的 revision（CAS）" },
        action: { type: "string", enum: [...ACTIONS], description: "要做的变更" },
        objective: { type: "string", description: "仅 edit：新的目标描述" },
        max_goal_rounds: { type: "integer", description: "仅 edit：新的自动续行上限" },
        summary: { type: "string", description: "仅 complete：一句话完成依据（必填）" },
        blocked_reason: { type: "string", description: "仅 blocked：具体原因（必填）" },
      },
      required: ["goal_id", "revision", "action"],
    },
    async run(input): Promise<ToolOutcome> {
      try {
        const goal = readGoal(session.log);
        if (!goal) throw new GoalError("GOAL_NOT_FOUND", "当前没有 goal");
        if (String(input.goal_id) !== goal.id) {
          throw new GoalError("GOAL_STALE_REVISION", `goal_id 不匹配（当前是 ${goal.id}）`);
        }
        if (Number(input.revision) !== goal.revision) {
          throw new GoalError(
            "GOAL_STALE_REVISION",
            `revision 过期（日志里是 ${goal.revision}，你给的是 ${String(input.revision)}）；先 get_goal 重新读`,
          );
        }
        const action = String(input.action) as Action;
        if (!ACTIONS.includes(action)) throw new GoalError("GOAL_INVALID", `未知 action：${action}`);
        const origin = currentRoundOrigin(session.log);

        let next: GoalSnapshot | null;
        switch (action) {
          case "edit": {
            requireHuman(session, "edit_goal");
            const objective = input.objective !== undefined ? validateObjective(input.objective) : goal.objective;
            const maxGoalRounds =
              input.max_goal_rounds !== undefined
                ? validateMaxRounds(input.max_goal_rounds, goal.maxGoalRounds)
                : goal.maxGoalRounds;
            next = deriveGoal(goal, { objective, maxGoalRounds });
            break;
          }
          case "pause":
            requireHuman(session, "pause_goal");
            next = deriveGoal(goal, { phase: "paused" });
            options.runtime.disarm(goal.id);
            break;
          case "resume":
            requireHuman(session, "resume_goal");
            if (goal.roundsStarted >= goal.maxGoalRounds) {
              throw new GoalError("GOAL_INVALID", "轮次上限已用尽，先 edit 提高 max_goal_rounds 再 resume");
            }
            next = deriveGoal(goal, { phase: "active", blockedReason: undefined });
            options.runtime.arm(goal.id);
            break;
          case "complete": {
            const summary = String(input.summary ?? "").trim();
            if (summary.length === 0) {
              throw new GoalError("GOAL_INVALID", "complete 必须给 summary（一句话完成依据，别只说「做完了」）");
            }
            next = deriveGoal(goal, { phase: "complete", summary, blockedReason: undefined });
            options.runtime.disarm(goal.id);
            break;
          }
          case "blocked": {
            const reason = String(input.blocked_reason ?? "").trim();
            if (reason.length === 0) throw new GoalError("GOAL_INVALID", "blocked 必须给 blocked_reason");
            if (origin === "goal" && goal.roundsStarted < blockedAfterRounds) {
              throw new GoalError(
                "GOAL_BLOCKED_TOO_EARLY",
                `自动轮里 blocked 需要先跑够 ${blockedAfterRounds} 轮（当前 ${goal.roundsStarted}）；先继续推进，或让用户决定`,
              );
            }
            next = deriveGoal(goal, { phase: "blocked", blockedReason: `model-reported: ${reason}` });
            options.runtime.disarm(goal.id);
            break;
          }
          case "clear":
            requireHuman(session, "clear_goal");
            appendGoalChange(session, null); // 墓碑：历史保留，当前 goal 变 null
            options.runtime.disarm(goal.id);
            options.emit?.("goal/change", { goal: null, activation: "disarmed" });
            return { content: JSON.stringify(goalView(null, false)) };
        }
        appendGoalChange(session, next);
        options.emit?.("goal/change", { goal: next, activation: options.runtime.isArmed(next.id) ? "armed" : "disarmed" });
        return { content: JSON.stringify(goalView(next, options.runtime.isArmed(next.id))) };
      } catch (err) {
        return invalid(err);
      }
    },
  };

  return [getGoal, createGoal, updateGoal];
}
