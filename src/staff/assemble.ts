/**
 * 员工装配。
 *
 * 员工是一个**独立会话上的 Agent**，不是 hub 里的一次性子代理：
 *   - 身份：kind="member"（系统提示词会切成员工身份，不是"子代理"）；
 *   - 工具：按角色 preset 收窄的常规工具 + 员工自己的记忆作用域 + 子代理工具；
 *   - 记忆：`memory_*` 全部带 `role=员工 slug`（只能碰自己的记忆）；
 *   - 会话可见性：session_* 只能看自己的会话（工具层强制）；
 *   - 事件：所有事件带 `agent=<员工 slug>`，Web 靠它过滤"我正在看哪个员工的会话"。
 *
 * 这里刻意**不复用** SubagentHub 的 buildChild：子代理身份/一次性语义/报告转交
 * 都与员工相反。员工自己开子代理时，走本文件里单独的 staffHub（深度按 kind 放宽到 2）。
 */

import type { Config } from "../adapters/config.ts";
import { AutoApproveChannel, DenyAllChannel } from "../adapters/approval.ts";
import { policyByName } from "../adapters/policy.ts";
import { normalizePolicyName } from "../core/policy-modes.ts";
import { Breaker } from "../core/breaker.ts";
import { InstructionSet } from "../core/instructions.ts";
import { Agent } from "../core/loop.ts";
import { buildL3Block, MEMORY_DIR } from "../core/memory.ts";
import { buildPreamble } from "../core/preamble.ts";
import { Session } from "../core/session.ts";
import { discoverSkills } from "../core/skills.ts";
import { SECTION_ORDERS, defaultSystemPromptRegistry, staticSection } from "../core/system-prompt.ts";
import { SESSIONS_DIR } from "../core/paths.ts";
import type { Emit, Llm, Tool } from "../domain/index.ts";
import {
  SubagentHub,
  createInterruptAgentTool,
  createSendMessageTool,
  createSubagentTool,
} from "../subagent/hub.ts";
import { resolvePreset } from "../subagent/presets.ts";
import { createAnchorTool, createRetractAnchorTool } from "../tools/anchor.ts";
import { ToolExecutor } from "../tools/executor.ts";
import { createMemoryTools } from "../tools/memory.ts";
import { createCraftTools } from "../tools/craft.ts";
import { createSkillTool } from "../tools/skill.ts";
import { createTodoTool } from "../tools/todo.ts";
import { createWebFetchTool, createWebSearchTool } from "../tools/web.ts";
import { defaultRegistry } from "../tools/index.ts";
import type { Employee } from "./types.ts";

export interface StaffAssemblyDeps {
  cfg: Config;
  llm: Llm;
  emit: Emit;
  /** 记忆目录（和主 agent 同一个库；员工按 role 隔离） */
  memoryDir: string;
  /** 会话目录（默认 SESSIONS_DIR） */
  sessionsDir?: string;
  /** 员工决定汇报时，把内容交给 leader 的通道 */
  report: (employee: Employee, summary: string) => void;
}

/** 员工自己开子代理时的工具面（子代理是一次性的，不碰记忆/员工工具）。 */
function createChildRegistry(session: Session, deps: StaffAssemblyDeps) {
  const cfg = deps.cfg;
  const reg = defaultRegistry({
    shell: true,
    shellJobs: false,
    cwd: cfg.cwd,
    sessionsDir: deps.sessionsDir ?? SESSIONS_DIR,
    sessionIds: [session.id],
  });
  if (cfg.webSearch || cfg.webFetch) {
    const web = {
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      session,
      emit: deps.emit,
      fetchMaxChars: cfg.webFetchMaxChars,
      searchMaxUses: cfg.webSearchMaxUses,
    };
    if (cfg.webSearch) reg.add(createWebSearchTool(web));
    if (cfg.webFetch) reg.add(createWebFetchTool(web));
  }
  return reg;
}

/** 员工自己往下派子代理用的 hub：深度 2（员工=1，其子代理=2）。 */
export function createStaffHub(deps: StaffAssemblyDeps): SubagentHub {
  const cfg = deps.cfg;
  const maxParallel = Math.max(1, cfg.staff.maxParallelSubagents);
  return new SubagentHub({
    llm: deps.llm,
    model: cfg.model,
    maxTokens: cfg.maxTokens,
    temperature: cfg.temperature,
    maxStepsPerTurn: cfg.maxStepsPerTurn,
    contextBudget: cfg.contextBudget,
    compactThreshold: cfg.compactThreshold,
    compactKeepLast: cfg.compactKeepLast,
    pruneThreshold: cfg.toolResultPruneThreshold,
    pruneHeadChars: cfg.pruneHeadChars,
    pruneTailChars: cfg.pruneTailChars,
    repeatThresholds: cfg.repeatThresholds,
    repeatPreviewChars: cfg.repeatPreviewChars,
    retryPolicy: {
      maxRetries: cfg.llmMaxRetries,
      baseDelayMs: cfg.llmRetryBaseDelayMs,
      maxDelayMs: cfg.llmRetryMaxDelayMs,
    },
    runtimeContext: cfg.runtimeContext,
    planModeStrict: cfg.planModeStrict,
    sandbox: {
      mode: cfg.sandboxMode,
      workspaceRoot: cfg.cwd,
      additionalWritableRoots: cfg.additionalWritableRoots,
      shellSandbox: cfg.sandboxShell,
    },
    policyName: cfg.staff.policy,
    maxParallelToolCalls: cfg.maxParallelToolCalls,
    baseTools: (s) => createChildRegistry(s, deps),
    systemPrompt: () => defaultSystemPromptRegistry({ images: cfg.attachments, browser: false }),
    preamble: () => buildPreamble({}),
    policy: policyByName(cfg.staff.policy, cfg.cwd),
    approvals: new AutoApproveChannel(),
    emit: deps.emit,
    maxDepth: 1,
    memberMaxDepth: 2,
    maxConcurrent: maxParallel,
    review: cfg.subagentReview,
    reportMaxChars: cfg.subagentReportChars,
  });
}

/**
 * 建一个员工 Agent。
 *
 * `session` 由调用方加载/创建（runtime 负责保证「同一个员工永远用同一个会话」）。
 */
export function createEmployeeAgent(
  session: Session,
  employee: Employee,
  deps: StaffAssemblyDeps,
  hub: SubagentHub,
  extraTools: readonly Tool[] = [],
): Agent {
  const cfg = deps.cfg;
  const preset = resolvePreset(employee.role);
  const emit: Emit = (type, data) => deps.emit(type, { ...data, agent: employee.id });
  const memoryDir = deps.memoryDir ?? MEMORY_DIR;
  const skillSet = cfg.skills ? discoverSkills({ cwd: cfg.cwd }) : { skills: [] };
  // 声明必须早于 registry（onJobFinish 闭包引用它）；赋值在 Agent 构造之后。
  let employeeAgent: Agent | undefined;

  const registry = defaultRegistry({
    shell: true,
    shellJobs: true,
    cwd: cfg.cwd,
    sessionsDir: deps.sessionsDir ?? SESSIONS_DIR,
    sessionIds: [session.id],
    onJobFinish: (job: { id: string; label: string; kind: string; status: string }, tail: string) => {
      // 员工的后台任务结束时唤醒自己（和主 agent 的 job 通知同一形态）
      void employeeAgent?.deliver(
        `[后台任务结束] ${job.label || job.id}（${job.kind}）状态：${job.status}\n${tail.slice(-2000)}`,
        "job",
      );
    },
  });
  registry.add(createAnchorTool(session)).add(createRetractAnchorTool(session));
  if (cfg.todo) {
    registry.add(createTodoTool(session, { allowParallelInProgress: cfg.todoAllowParallelInProgress, emit }));
  }
  if (skillSet.skills.length > 0) {
    registry.add(createSkillTool({ skills: skillSet.skills, emit }));
  }
  if (cfg.memory) {
    for (const tool of createMemoryTools({ dir: memoryDir, role: employee.id })) {
      registry.add(tool);
    }
  }
  if (cfg.craft) {
    for (const tool of createCraftTools({ dir: memoryDir })) registry.add(tool);
  }
  if (cfg.webSearch || cfg.webFetch) {
    const web = {
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      session,
      emit,
      fetchMaxChars: cfg.webFetchMaxChars,
      searchMaxUses: cfg.webSearchMaxUses,
    };
    if (cfg.webSearch) registry.add(createWebSearchTool(web));
    if (cfg.webFetch) registry.add(createWebFetchTool(web));
  }

  // 员工**自己决定**什么时候向 leader 汇报；宿主不自动转发每一轮结果（用户明确要求）。
  const reportTool: Tool = {
    name: "staff_report",
    description:
      "向 leader 汇报一次进展或交付（只有你判断这一轮工作可以交付、且确实需要 leader 知道时才调用）。" +
      "summary 写清：做了什么、证据（文件路径:行号 / 命令输出 / 链接）、未完成与风险。" +
      "不要为了刷存在感反复调用；leader 收到后会决定下一步。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        summary: { type: "string", description: "汇报正文（结论先行 + 证据 + 未完成项）" },
        status: {
          type: "string",
          enum: ["completed", "partial", "blocked"],
          description: "这一轮的状态：完成 / 部分完成 / 卡住",
        },
      },
      required: ["summary"],
    },
    async run(input): Promise<{ content: string; isError?: boolean }> {
      const summary = String(input.summary ?? "").trim();
      if (!summary) return { content: "错误：summary 不能为空。", isError: true };
      const status = input.status ? String(input.status) : "completed";
      deps.report(employee, `[${status}] ${summary}`);
      return { content: "已把汇报发给 leader（如果 leader 正在跑，会在它下一轮开始前送达）。本轮可以结束了。" };
    },
  };
  registry.add(reportTool);
  // 宿主注入的额外工具（例如团队任务板：task_ack/task_fail/task_progress/task_list）
  for (const tool of extraTools) registry.add(tool);

  /**
   * 员工**不做工具面收窄**（用户明确：员工和主 agent 同权限，只是会话隔离）。
   *
   * 角色（research / sales / dev …）只决定**系统提示词里的岗位说明**，不拿走写/执行能力：
   * 一个"研究员工"照样需要 write_file 记笔记、run_shell 跑复现。
   * 真正要限制能力的是**一次性子代理**——那个在 `subagent` 调用里按 `sandbox` 字段授予。
   */

  const instructions = cfg.instructions ? new InstructionSet({ cwd: cfg.cwd, maxChars: cfg.instructionsMaxChars }) : undefined;
  const preamble = () =>
    buildPreamble({
      ...(instructions ? { instructions } : {}),
      ...(skillSet.skills.length > 0 ? { skills: skillSet.skills } : {}),
      memory: {
        // 员工看到"团队画像 + 自己的角色画像"，看不到别人的角色画像（buildL3Block 按 role 组装）
        render: () => buildL3Block({ dir: memoryDir, role: employee.id })?.text ?? "",
      },
    });

  const systemPrompt = defaultSystemPromptRegistry({ images: cfg.attachments, browser: false });
  if (preset.guidance) {
    systemPrompt.add(staticSection("preset-guidance", SECTION_ORDERS.PRESET_GUIDANCE, preset.guidance));
  }

  // 员工决定汇报时才把内容交给 leader（由运行时注入的 report 通道处理，这里不加自动转发）。
  const approvals =
    normalizePolicyName(cfg.staff.policy) === "ask" ? new DenyAllChannel() : new AutoApproveChannel();

  const agent = new Agent({
    id: employee.id,
    depth: 1,
    kind: "member",
    parentId: "lead",
    displayName: employee.name,
    roleLabel: employee.roleLabel,
    model: cfg.model,
    maxTokens: cfg.maxTokens,
    temperature: cfg.temperature,
    session,
    llm: deps.llm,
    registry,
    runner: new ToolExecutor(registry, { maxParallelToolCalls: cfg.maxParallelToolCalls, emit }),
    systemPrompt,
    preamble,
    policy: policyByName(cfg.staff.policy, cfg.cwd),
    approvals,
    emit,
    maxStepsPerTurn: cfg.maxStepsPerTurn,
    contextBudget: cfg.contextBudget,
    compactThreshold: cfg.compactThreshold,
    compactKeepLast: cfg.compactKeepLast,
    pruneThreshold: cfg.toolResultPruneThreshold,
    pruneHeadChars: cfg.pruneHeadChars,
    pruneTailChars: cfg.pruneTailChars,
    repeatThresholds: cfg.repeatThresholds,
    repeatPreviewChars: cfg.repeatPreviewChars,
    retryPolicy: {
      maxRetries: cfg.llmMaxRetries,
      baseDelayMs: cfg.llmRetryBaseDelayMs,
      maxDelayMs: cfg.llmRetryMaxDelayMs,
    },
    breaker: new Breaker({ name: `staff:${employee.id}`, failureThreshold: cfg.breakerThreshold, cooldownMs: cfg.breakerCooldownMs }),
    runtimeContext: cfg.runtimeContext,
    planModeStrict: cfg.planModeStrict,
    sandbox: {
      mode: cfg.sandboxMode,
      workspaceRoot: cfg.cwd,
      additionalWritableRoots: cfg.additionalWritableRoots,
      shellSandbox: cfg.sandboxShell,
    },
    policyName: cfg.staff.policy,
  });
  employeeAgent = agent;

  // 员工可以继续在自己名下开子代理（结果只回员工会话）
  registry.add(createSubagentTool(hub, agent, "subagent"));
  registry.add(createSubagentTool(hub, agent, "subagent_fork"));
  registry.add(createSendMessageTool(hub));
  registry.add(createInterruptAgentTool(hub));

  return agent;
}
