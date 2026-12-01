/**
 * `workflow` 工具：模型写脚本，运行时执行，脚本里编排大量子代理。
 *
 * 这个工具与普通工具最大的不同：**它会在执行前先亮明计划**。
 *
 * 因为它的代价不是"多一次请求"，而是"可能一口气跑几十个子代理"。
 * 用户必须事先知道：要跑几个阶段、大概多少个 agent、大约多少 token，然后再决定。
 * 这不是可选的贴心设计 —— 用户不知情的批量执行是最贵的坑。
 */

import type { Agent } from "../core/loop.ts";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import type { SubagentHub } from "../subagent/hub.ts";
import type { Emit, Tool, ToolOutcome } from "../domain/index.ts";
import { runWorkflow } from "./runner.ts";
import type { WorkflowEvent } from "./runner.ts";

export interface WorkflowLimits {
  /** agent() 的最大并发 */
  maxConcurrent: number;
  /** 本次运行最多起多少个子代理 */
  maxAgents: number;
  /** 单个子代理的粗略 token 估计（用于成本预告，不是承诺值） */
  tokensPerAgent: number;
  /** 整段脚本的墙钟上限 */
  timeoutMs?: number;
}

export interface WorkflowPlan {
  phases: string[];
  expectedAgents: number;
  estimateTokens: number;
  reason: string;
}

export interface WorkflowToolDeps {
  hub: SubagentHub;
  owner: Agent;
  emit: Emit;
  limits: WorkflowLimits;
  /** 执行前的确认闸门；不提供表示自动通过（只打印计划） */
  confirm?: (plan: WorkflowPlan) => Promise<{ approved: boolean; reason?: string }>;
}

export function createWorkflowTool(deps: WorkflowToolDeps): Tool {
  const { hub, owner, emit, limits } = deps;

  return {
    name: "workflow",
    description:
      "把批量任务交给一段你自己写的编排脚本，由运行时执行，主对话只拿到最终结果。" +
      "适合：同一件事要跑在很多条目上（批量审计/迁移/检索），或需要固定的多阶段流水线。" +
      "**会消耗大量 token**，所以必须先在 phases 里声明阶段、在 expected_agents 里给出预计子代理数量。" +
      "脚本里可用的钩子：agent(prompt,{preset,thoroughness}) / pipeline(items,...stages) / parallel([...]) / " +
      "phase(title) / log(msg) / args。脚本没有文件系统、网络和定时器；最后用 return 返回结果。" +
      "失败语义：pipeline 里某个 item 抛错会变成 null，其余继续；钩子误用会终止整个脚本。",
    // 为什么是 read 而不是 exec：
    // 脚本本身跑在独立 Node permission 子进程里（fs 默认全拒），
// 且脚本作用域拿不到 require/process/fetch/定时器，只能调六个钩子；
    // 真正的副作用全部发生在子代理的工具调用上，而那些调用**逐个过 policy**。
    // 所以这个工具本身没有直接写能力，把它标成 exec 只会让 readonly 模式下完全用不了 workflow。
    // 它真正的风险是"烧很多 token"，那由执行前的计划闸门来管，不是 policy 的职责。
    risk: "read",
    // ── 系统提示词段位：什么时候该用 workflow，由工具自己声明 ──
    promptSection: {
      order: SECTION_ORDERS.TOOL_WORKFLOW,
      render: () =>
        `关于 workflow：
- 当任务是"同一件事跑在很多条目上"或"固定的多阶段流水线"时，用 workflow 把编排写进脚本，
  而不是在主对话里一轮一轮调工具 —— 中间结果留在脚本变量里，不进上下文。
- 它会消耗大量 token：必须在 phases 里声明阶段、在 expected_agents 里给出预计子代理数量（宁可略高估）。
- 单个任务不值得用 workflow；直接做或用 subagent 更快。`,
    },
    inputSchema: {
      type: "object",
      // 显式严格：workflow 的入参会先变成一份给用户看的计划，
      // 参数拼错不能悄悄按默认值跑起来（那会烧掉一整批子代理的 token）
      additionalProperties: false,
      properties: {
        script: { type: "string", description: "要执行的 JS 脚本（async 函数体），最后用 return 返回结果" },
        phases: {
          type: "array",
          description: "计划中的阶段名列表，用于执行前向用户展示。必须与实际 phase() 调用大致一致",
          items: { type: "string" },
        },
        expected_agents: {
          type: "integer",
          description: "预计启动多少个子代理（用于成本预告）。宁可略高估",
        },
        reason: { type: "string", description: "为什么这个任务适合用 workflow 而不是逐轮做" },
        args: {
          type: "object",
          // 这里的开放是**有意的**：args 是脚本自己约定的形状，宿主管不了，
          // 所以显式写 true —— 元校验要求每个 object 节点表态，不许吃默认值。
          additionalProperties: true,
          description: "传给脚本的 args 全局变量（可选）",
        },
      },
      required: ["script", "phases", "expected_agents", "reason"],
    },
    async run(input, ctx): Promise<ToolOutcome> {
      const script = String(input.script ?? "").trim();
      if (!script) return { content: "错误：script 不能为空。", isError: true };

      const phases = Array.isArray(input.phases) ? (input.phases as unknown[]).map(String) : [];
      if (phases.length === 0) {
        return { content: "错误：phases 不能为空 —— 执行前必须向用户展示计划。", isError: true };
      }

      const expectedAgents = Number(input.expected_agents ?? 0);
      if (!Number.isFinite(expectedAgents) || expectedAgents <= 0) {
        return { content: "错误：expected_agents 必须是正整数（用于成本预告）。", isError: true };
      }
      if (expectedAgents > limits.maxAgents) {
        return {
          content: `错误：预计 ${expectedAgents} 个子代理，超过本次运行上限 ${limits.maxAgents}。请拆成多次，或缩小范围。`,
          isError: true,
        };
      }

      const reason = String(input.reason ?? "").trim();
      if (!reason) return { content: "错误：reason 不能为空（要说明为什么用 workflow）。", isError: true };

      const plan: WorkflowPlan = {
        phases,
        expectedAgents,
        estimateTokens: expectedAgents * limits.tokensPerAgent,
        reason,
      };

      // ── 执行前亮明计划 ──
      emit("workflow/plan", { ...plan });

      if (deps.confirm) {
        const answer = await deps.confirm(plan);
        if (!answer.approved) {
          emit("workflow/cancelled", { reason: answer.reason ?? "用户拒绝" });
          return { content: `用户取消了这个 workflow（${answer.reason ?? "未批准"}）。可以改用逐个 subagent，或缩小范围。`, isError: true };
        }
      }

      // ── 执行 ──
      let actualTokens = 0;

      const result = await runWorkflow({
        script,
        args: input.args,
        maxConcurrent: limits.maxConcurrent,
        maxAgents: limits.maxAgents,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(limits.timeoutMs !== undefined ? { timeoutMs: limits.timeoutMs } : {}),
        runAgent: async (prompt, callOpts, meta) => {
          const r = await hub.runOnce({
            parent: owner,
            prompt,
            description: callOpts.label ?? `workflow agent #${meta.index}`,
            ...(callOpts.preset ? { preset: callOpts.preset } : {}),
            ...(callOpts.thoroughness ? { thoroughness: callOpts.thoroughness } : {}),
            fork: false,
          }, meta.signal ? { signal: meta.signal } : {});
          actualTokens += r.usage.input + r.usage.output;
          if (r.status !== "completed") {
            throw new Error(`子代理 ${r.name} 未正常完成（status=${r.status}）`);
          }
          return r.output;
        },
        onEvent: (e: WorkflowEvent) => {
          switch (e.type) {
            case "phase":
              emit("workflow/phase", { name: e.name });
              break;
            case "agent:start":
              emit("workflow/agent", { index: e.index, phase: e.phase, label: e.label, prompt: e.prompt, state: "start" });
              break;
            case "agent:done":
              emit("workflow/agent", {
                index: e.index,
                label: e.label,
                ok: e.outcome === "completed",
                outcome: e.outcome,
                chars: e.chars,
                state: "done",
              });
              break;
            case "log":
              emit("workflow/log", { message: e.message });
              break;
          }
        },
      });

      emit("workflow/end", {
        ok: result.ok,
        stopReason: result.stopReason,
        agents: result.stats.agents,
        failed: result.stats.failed,
        ms: result.stats.ms,
        tokens: actualTokens,
        estimateTokens: plan.estimateTokens,
      });

      // 取消与失败要分开报：取消是用户的决定，不是错误
      if (result.stopReason === "cancelled") {
        return {
          content:
            `workflow 已取消：${result.error ?? "cancelled"}\n` +
            `已启动 ${result.stats.agents} 个子代理（其中 ${result.stats.cancelled} 个被取消、${result.stats.failed} 个失败），` +
            `耗时 ${result.stats.ms}ms，实际消耗 ↑↓ 约 ${actualTokens} tokens。\n` +
            `如果需要，可以缩小范围后重新发起。`,
          isError: true,
        };
      }

      if (!result.ok) {
        return {
          content:
            `workflow 失败：${result.error ?? "未知错误"}\n` +
            `已启动 ${result.stats.agents} 个子代理（失败 ${result.stats.failed}），耗时 ${result.stats.ms}ms，` +
            `实际消耗 ↑↓ 约 ${actualTokens} tokens。`,
          isError: true,
        };
      }

      const rendered = renderValue(result.value);
      return {
        content:
          `workflow 完成：${result.stats.agents} 个子代理（失败 ${result.stats.failed}），` +
          `阶段 [${result.stats.phases.join(" → ")}]，耗时 ${result.stats.ms}ms，` +
          `实际 ↑↓ 约 ${actualTokens} tokens（预估 ${plan.estimateTokens}）。\n` +
          `结果：\n${rendered}`,
      };
    },
  };
}

/** 结果转文本：JSON 优先，太长就截断（主上下文不该被脚本返回值撑爆）。 */
function renderValue(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text === undefined) return "(脚本没有 return 值)";
  const MAX = 6000;
  if (text.length <= MAX) return text;
  return `${text.slice(0, MAX)}\n…（结果已截断 ${text.length - MAX} 字符，完整内容在日志里）`;
}

