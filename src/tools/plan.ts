/**
 * `exit_plan_mode` 工具（阶段 2 · 2.2）。
 *
 * 对齐两家：
 *   - DSH：计划是 Markdown、以 `#` 标题开头；工具提交后等**交互评审**（Approve / Keep planning）；
 *   - Claude：计划交人评审、批准后才离开 plan mode。
 *
 * 我们的做法：计划作为工具参数（不引入 plan 文件），通过既有的**审批通道**审阅——
 * CLI 走 stdin 的 y/n、Web 走审批卡、policy=allow 时自动批准（无人值守场景）。
 */

import type { Session } from "../core/session.ts";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import {
  PlanModeError,
  appendPlanMode,
  newPlanReviewId,
  readPlanMode,
  validatePlan,
} from "../core/plan-mode.ts";
import type { ApprovalChannel } from "../domain/index.ts";
import type { Emit, Tool, ToolOutcome } from "../domain/index.ts";

export interface ExitPlanModeOptions {
  approvals?: ApprovalChannel;
  emit?: Emit;
}

export function createExitPlanModeTool(session: Session, options: ExitPlanModeOptions): Tool {
  return {
    name: "exit_plan_mode",
    description:
      "计划完成后提交完整计划、请求用户批准并退出计划模式。只在计划模式激活时可用；" +
      "plan 必须是 Markdown 且第一行是以 # 开头的标题。批准后就可以开始执行；被拒绝会带反馈回来。",
    risk: "read", // 只写会话日志 + 走审批通道；不改外部世界
    isConcurrencySafe: () => false,
    promptSection: {
      order: SECTION_ORDERS.TOOL_PLAN,
      render: () =>
        `关于计划模式（plan mode，只在用户开启时生效）：
- 计划模式激活时，系统提示词/运行时上下文会明确告诉你；此时**只调研与设计**，不要改文件、不要跑有副作用的命令（严格模式会直接拒绝写类工具）。
- 完成调研后，调用 \`exit_plan_mode\`：plan 参数放**完整 Markdown 计划**，第一行必须是 \`# 标题\`。
- 计划要具体到"改哪些文件、按什么顺序、怎么验证"，不要写空话。批准后你会退出计划模式继续执行；被拒绝会收到反馈，据此修订后再提交。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        plan: {
          type: "string",
          description: "完整计划（Markdown，第一行是 # 标题）。批准后系统会退出计划模式。",
        },
      },
      required: ["plan"],
    },
    async run(input): Promise<ToolOutcome> {
      try {
        const state = readPlanMode(session.log);
        if (!state.active) {
          throw new PlanModeError("PLAN_NOT_ACTIVE", "当前不在计划模式；不需要（也不能）提交计划");
        }
        const plan = validatePlan(input.plan);
        if (!options.approvals) {
          throw new PlanModeError(
            "PLAN_REVIEW_UNAVAILABLE",
            "这个部署没有审批通道，无法评审计划；让用户用 /plan off 手动退出计划模式",
          );
        }
        const decision = await options.approvals.ask({
          id: newPlanReviewId(),
          name: "exit_plan_mode",
          risk: "write",
          input: { plan },
          reason: "计划已提交，请审阅：批准后退出计划模式并开始执行；拒绝请给反馈",
        });
        if (!decision.approved) {
          options.emit?.("plan/rejected", {
            feedback: decision.reason ?? "",
            chars: plan.length,
          });
          return {
            content:
              "计划**未被批准**，仍在计划模式。" +
              (decision.reason ? `\n用户反馈：${decision.reason}` : "\n用户没有给意见。") +
              "\n请根据反馈修订计划，再调用 exit_plan_mode 重新提交。",
          };
        }
        const next = appendPlanMode(session, {
          active: false,
          plan,
          approvedAt: new Date().toISOString(),
        });
        options.emit?.("plan/approved", { chars: plan.length, at: next.approvedAt });
        return {
          // 批准的是**计划文本**，不是"接下来所有工具调用"。写清边界，
          // 否则一个被注入的模型会把"计划批过了"当成"写权限到手了"。
          content:
            `计划已批准，已退出计划模式。现在可以开始执行了。\n` +
            `批准范围 = 这份计划本身；执行时每个写/执行类工具仍然要过各自的策略检查点。\n\n` +
            `（计划开头）\n${plan.split(/\r?\n/).slice(0, 3).join("\n")}`,
        };
      } catch (err) {
        if (err instanceof PlanModeError) {
          return { content: `错误（${err.code}）：${err.message}`, isError: true };
        }
        throw err;
      }
    },
  };
}
