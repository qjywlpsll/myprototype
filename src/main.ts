#!/usr/bin/env node
/**
 * 入口：装配 + 运行。这一层只做"接线"，不含任何业务判断。
 *
 *   node src/main.ts                      交互式
 *   node src/main.ts -p "看看这个项目"      一次性
 *   node src/main.ts --policy readonly    只读模式
 *   node src/main.ts --policy trust       完全信任（不审批、无路径围栏、本机全盘读写）
 *   node src/main.ts --list               列会话
 *   node src/main.ts --resume s_xxx       继续会话
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";

import { Agent } from "./core/loop.ts";
import { Session } from "./core/session.ts";
import { DeepSeekLlm } from "./adapters/llm.ts";
import { loadConfig } from "./adapters/config.ts";
import { policyByName } from "./adapters/policy.ts";
import { isTrustPolicy, normalizePolicyName } from "./core/policy-modes.ts";
import { validateMode } from "./core/sandbox.ts";
import { AutoApproveChannel, DenyAllChannel, StdinApprovalChannel } from "./adapters/approval.ts";
import { StdinQuestionChannel } from "./adapters/question.ts";
import { installProcessGuards } from "./adapters/fatal.ts";
import { Breaker } from "./core/breaker.ts";
import { createTrace } from "./cli/render.ts";
import { bold, cyan, dim, green, paint, parseArgs, printHelp, yellow } from "./cli/args.ts";
import { readSystemPromptOverride } from "./cli/prompt.ts";
import { defaultSystemPromptRegistry } from "./core/system-prompt.ts";
import { defaultRegistry } from "./tools/index.ts";
import { ToolExecutor } from "./tools/executor.ts";
import { SubagentHub, createSubagentTool, createSendMessageTool, createInterruptAgentTool } from "./subagent/hub.ts";
import { createWorkflowTool } from "./workflow/tool.ts";
import { createAnchorTool, createRetractAnchorTool } from "./tools/anchor.ts";
import { createTodoTool } from "./tools/todo.ts";
import { createGoalTools } from "./tools/goal.ts";
import { GoalRuntime, driveToGoal } from "./core/goal-driver.ts";
import { createExitPlanModeTool } from "./tools/plan.ts";
import { appendPlanMode, readPlanMode } from "./core/plan-mode.ts";
import { createAskUserTool } from "./tools/ask-user.ts";
import { createWebFetchTool, createWebSearchTool } from "./tools/web.ts";
import { createSkillTool } from "./tools/skill.ts";
import { createMemoryTools } from "./tools/memory.ts";
import { createCraftTools } from "./tools/craft.ts";
import { buildL3Block, MEMORY_DIR } from "./core/memory.ts";
import { distill } from "./core/memory-distill.ts";
import type { Message } from "./domain/index.ts";
import { InstructionSet } from "./core/instructions.ts";
import { discoverSkills } from "./core/skills.ts";
import { attachMcpTools, createMcpLoaderTool, formatMcpCatalog } from "./mcp/tools.ts";
import { closeAllShellSessions } from "./adapters/shell-session.ts";
import { closeAllJobRegistries } from "./adapters/jobs.ts";
import { formatJobNotification } from "./tools/jobs.ts";
import { createLspManager, closeAllLspManagers } from "./lsp/manager.ts";
import { AttachmentStore } from "./adapters/attachments.ts";
import { BROWSER_SERVER_NAME, expandBrowserUse } from "./adapters/browser-use.ts";
import { setAttachmentStore } from "./tools/fs.ts";
import type { ImageMeta } from "./domain/index.ts";
import { createLspTool } from "./tools/lsp.ts";
import { buildPreamble } from "./core/preamble.ts";
import { StaffRuntime } from "./staff/runtime.ts";
import { readRegistry } from "./staff/store.ts";
import { TaskStore } from "./team/task-store.ts";
import { TaskDispatcher } from "./team/dispatcher.ts";
import { TriggerService } from "./triggers/service.ts";
import { createTriggerTools } from "./triggers/tools.ts";
import { markHumanActivity } from "./core/human-activity.ts";
import { SESSIONS_DIR } from "./core/paths.ts";

/**
 * 记录"用户最后使用的会话"（与 Web 宿主共用同一份 sessions/last-active-session.json）。
 *
 * 定时任务的 target=this_session 用它把自检追加到用户的会话里；只记**人工发起**的
 * 运行（CLI 的 run 一定是人发起的），不记定时任务自己的运行。
 */
function rememberActiveSessionForSchedule(session: Session): void {
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(SESSIONS_DIR, "last-active-session.json"),
      JSON.stringify({ id: session.id, at: new Date().toISOString() }),
      "utf8",
    );
  } catch {
    /* 打点失败不影响主流程 */
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // CLI 启动本身就是人工在场：告诉后台的 Web 宿主"别把我当成离开了"。
  // 这是跨进程打点（sessions/human-activity.json），定时任务的 requireIdle 会读它。
  markHumanActivity("cli:start");

  if (args.list) {
    const all = Session.list();
    // 员工的会话不进普通会话列表（它们是"员工的工作记录"，用 /staff 或 Web 左侧员工区看）
    const staffSessions = new Set(readRegistry().employees.map((e) => e.sessionId));
    const visible = all.filter((r) => !staffSessions.has(r.id));
    const hiddenStaff = all.length - visible.length;
    // 默认只列顶层会话（和 Web 侧栏保持一致）；--all 连子代理会话一起列出来
    const rows = args.all ? visible : visible.filter((r) => !r.parent && !(r.depth && r.depth > 0));
    if (rows.length === 0) {
      stdout.write(dim("还没有会话。\n"));
      return;
    }
    if (!args.all) {
      const hidden = visible.length - rows.length;
      if (hidden > 0) stdout.write(dim(`（已隐藏 ${hidden} 个子代理会话，用 --list --all 查看）\n`));
    }
    if (hiddenStaff > 0) stdout.write(dim(`（已隐藏 ${hiddenStaff} 个员工会话；/staff 查看员工）\n`));
    for (const r of rows) {
      // 子代理会话缩进 + 标出父会话，这样一眼能看出它是谁生的
      const isChild = Boolean(r.parent) || Boolean(r.depth && r.depth > 0);
      const indent = isChild ? "  └ " : "";
      const origin = isChild ? dim(` [${r.parent ?? "?"} d${r.depth ?? "?"}]`) : "";
      stdout.write(`${indent}${cyan(r.id)}  ${dim(r.updatedAt)}  ${dim(r.events + " 事件")}${origin}  ${r.preview}\n`);
    }
    return;
  }

  const cfg = loadConfig({
    ...(args.policy ? { policy: args.policy } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.cwd ? { cwd: args.cwd } : {}),
  });

  if (!fs.existsSync(cfg.cwd)) {
    stdout.write(`工作目录不存在：${cfg.cwd}\n`);
    process.exit(1);
  }

  // 策略名必须显式可识别：未知名字如果静默回落到 allow，一次拼写错误就等于"全放行"。
  const policyName = normalizePolicyName(cfg.policy);
  if (!policyName) {
    stdout.write(`无效策略：${cfg.policy}（只能是 readonly / ask / allow / trust）\n`);
    process.exit(1);
  }
  cfg.policy = policyName;

  // 沙箱名同样必须显式可识别：它决定"写到哪里"，拼错一个字就等于换了边界。
  // 以前只校验了 policy，`--sandbox workspace_wirte` 会被当成原始字符串一路传下去。
  try {
    cfg.sandboxMode = validateMode(args.sandbox ?? cfg.sandboxMode);
  } catch (err) {
    stdout.write(`无效沙箱：${args.sandbox ?? cfg.sandboxMode}——${(err as Error).message}\n`);
    process.exit(1);
  }

  // 完全信任是唯一会放开沙箱的一档：启动时就把后果摆在用户眼前，而不是等他写坏东西才发现。
  if (isTrustPolicy(cfg.policy)) {
    stdout.write(yellow("  ⚠ policy=trust（完全信任）：不弹审批、无路径围栏，本机任意路径可读/可写/可删改\n"));
  }
  // 员工是**无人值守**的：staff.policy=allow 意味着它们干活时不问人。
  // 默认值保持 allow（改成 ask 会让员工永远等不到批准），但必须在启动时说出来 ——
  // 员工权限：与主 agent 相同的**能力**（全写、全工具），会话隔离。
  // 主会话的 policy 是"用户自己这一轮要不要被拦"，不传给员工。
  if (cfg.staff.enabled) {
    stdout.write(
      dim(
        `  员工权限：policy=${cfg.staff.policy} · 沙箱 ${cfg.sandboxMode}（与主会话同能力；仅会话隔离）\n`,
      ),
    );
    if (cfg.staff.policy === "ask") {
      stdout.write(
        yellow("  ⚠ staff.policy=ask：员工无人值守，会一直等不到批准（建议 allow / readonly）\n"),
      );
    }
  }

  // ── 会话 ──
  let session: Session;
  let resumed = false;
  if (args.resume) {
    session = Session.load(args.resume);
    resumed = true;
    if (session.meta.model && !args.model) cfg.model = session.meta.model;
    // 中断修复只在"本进程要接着写这条会话"时做：Session.load 本身只读、无副作用。
    const repaired = session.repairInterruptedTail();
    if (repaired > 0) {
      stdout.write(dim(`  上次运行中断，已补 ${repaired} 条缺失的工具结果\n`));
    }
  } else {
    session = Session.create({ model: cfg.model, cwd: cfg.cwd });
    // 0.5：系统提示词不再是一段写死的字符串，也不再在创建会话时手写。
    // 它由段位注册表在**第一步之前**装配、由 Agent 准入（见 core/system-prompt.ts）。
  }

  // ── 装配 ──
  // 图片附件：字节存 sessions/attachments（gitignored），日志里只有元数据。
  const attachments = cfg.attachments
    ? new AttachmentStore({
        dir: path.join(cfg.cwd, "sessions", "attachments"),
        maxBytes: cfg.attachmentMaxBytes,
        maxDimension: cfg.attachmentMaxDimension,
      })
    : undefined;
  if (attachments) setAttachmentStore(attachments);

  /** --image 列表 → 附件元数据（失败直接报错退出：图没发出去就不该假装发了） */
  const initialImages: ImageMeta[] = [];
  for (const file of args.images ?? []) {
    if (!attachments) {
      stdout.write(yellow("  这个部署关了图片附件（attachments=false），--image 被忽略。\n"));
      break;
    }
    try {
      const abs = path.resolve(cfg.cwd, file);
      initialImages.push(attachments.save(fs.readFileSync(abs), { source: file }));
    } catch (err) {
      stdout.write(`\n图片附加失败：${file} —— ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  }
  if (initialImages.length > cfg.attachmentMaxImagesPerMessage) {
    stdout.write(`\n图片太多：${initialImages.length} 张 > 单条上限 ${cfg.attachmentMaxImagesPerMessage}\n`);
    process.exit(1);
  }

  const llm = new DeepSeekLlm({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    idleTimeoutMs: cfg.llmIdleTimeoutMs,
    ...(attachments ? { attachments } : {}),
  });

  const approvals =
    args.yes || cfg.policy === "allow" || isTrustPolicy(cfg.policy)
      ? new AutoApproveChannel()
      : stdin.isTTY
        ? new StdinApprovalChannel()
        : new DenyAllChannel();

  const trace = createTrace({ stream: !args.quiet, toolOutput: !args.quiet });

  /**
   * ask_user 只在**真的有人能回答**时才注册。
   *
   * 工具存在与否就是能力存在与否：非交互跑（管道/CI/`-p` 且 stdin 不是 TTY）时
   * 干脆不把这个工具发给模型 —— 发出去也只能返回"没人回答"，白白烧 schema token，
   * 还会诱导模型停下来等人。
   */
  const questions = cfg.askUser && !args.noAsk && stdin.isTTY ? new StdinQuestionChannel() : undefined;

  /** 部署级覆盖：工作目录下有 SYSTEM.md 就整段替换装配结果 */
  const systemPromptOverride = readSystemPromptOverride(cfg.cwd);

  // 项目规则：AGENTS.md（向上发现、由外到内、按 mtime 缓存）。每步装配时 render。
  const instructions = cfg.instructions ? new InstructionSet({ cwd: cfg.cwd, maxChars: cfg.instructionsMaxChars }) : undefined;
  // 技能：只把目录放进系统提示词；正文靠 skill 工具按需加载（渐进披露）。
  const skillSet = cfg.skills ? discoverSkills({ cwd: cfg.cwd }) : { skills: [], problems: [] };
  for (const problem of skillSet.problems) {
    stdout.write(dim(`  技能被跳过：${problem.path} —— ${problem.reason}\n`));
  }

  // 长期记忆（L3 身份 / L2 场景 / L1 原子）。
  // **只有 L3 常驻上下文**；L2/L1 一律按需检索 —— 常驻越多越容易撑爆窗口。
  // 记忆库为空时这里什么都不注入（不产生空壳段落）。
  const memoryDir = cfg.memoryDir ? path.resolve(cfg.cwd, cfg.memoryDir) : MEMORY_DIR;
  const memorySource = {
    render: (): string => {
      const block = buildL3Block({ dir: memoryDir, maxChars: cfg.memoryL3MaxChars });
      return block?.text ?? "";
    },
  };

  // MCP：连外部服务器，把它们的工具注册进同一个表。
  // **一个服务器挂了不影响别的** —— 失败打印出来继续跑。
  // 浏览器（1.6）：对齐 DSH —— 不自己实现，展开成一条 Playwright MCP 的服务器配置。
  // 和普通 MCP 走同一条装配路径（注册表里就是 mcp__browser__* 工具）。
  const browserExpanded = cfg.browserUse.enabled ? expandBrowserUse(cfg.browserUse, cfg.cwd) : undefined;
  if (browserExpanded?.problem) {
    stdout.write(yellow(`  浏览器配置有问题：${browserExpanded.problem}\n`));
  }
  const mcpServers = {
    ...(cfg.mcp ? cfg.mcpServers : {}),
    ...(browserExpanded && !browserExpanded.problem ? { [BROWSER_SERVER_NAME]: browserExpanded.server } : {}),
  };
  const mcp = Object.keys(mcpServers).length > 0
    ? await attachMcpTools(mcpServers, {
        emit: trace.emit,
        ...(attachments ? { attachments } : {}),
        // 服务器级熔断：连续失败到阈值就不再等一次 30s 超时
        ...(cfg.breakerThreshold > 0
          ? { breaker: { failureThreshold: cfg.breakerThreshold, cooldownMs: cfg.breakerCooldownMs } }
          : {}),
      })
    : { tools: [], clients: [], servers: [], failures: [], pendingLoaders: [] };
  for (const server of mcp.servers) {
    stdout.write(dim(`  MCP 已连：${server.name}（${server.tools.length} 个工具${server.protocolVersion ? ` · ${server.protocolVersion}` : ""}）\n`));
  }
  for (const failure of mcp.failures) stdout.write(dim(`  MCP 跳过：${failure.name} —— ${failure.reason}\n`));

  // 持久指令前言：规则 + 技能目录 + 按需 MCP 目录。
  // 每请求现算、拼在消息最前面（不占 surface、不累积）。**不进系统提示词**：
  // 改一行 AGENTS.md 不该让整条 system 消息换掉（前缀缓存）——官方两家都是这么分的。
  const mcpCatalogs = mcp.pendingLoaders.map((loader) =>
    formatMcpCatalog(loader.serverName, loader.infos, loader.catalogDescriptionMaxLength),
  );
  const preamble = () =>
    buildPreamble({
      ...(instructions ? { instructions } : {}),
      skills: skillSet.skills,
      mcpCatalogs,
      // L3 身份画像：每步现算（内部按 mtime 缓存），记忆库空时不产生任何块
      ...(cfg.memory ? { memory: memorySource } : {}),
    });

  // 持久目标（goal）：进程级"续行武装"表 —— 新进程默认不武装（重启后不自动复活工作）。
  const goalRuntime = new GoalRuntime();

  // 语义诊断（LSP）：进程级一个 manager（语言服务器启动贵，会话要复用）。
  // 注意：这段声明必须在 baseTools 之前（baseTools 会被子代理/工作流调用，闭包捕获它）。
  const lspManager =
    cfg.lsp && Object.keys(cfg.lspServers).length > 0
      ? createLspManager({ cwd: cfg.cwd, servers: cfg.lspServers, emit: trace.emit })
      : undefined;
  for (const problem of lspManager?.configuredProblems ?? []) {
    stdout.write(dim(`  LSP 跳过：${problem.name} —— ${problem.reason}\n`));
  }

  /** 基础工具集（不含 subagent）：锚点工具要绑到具体会话上。 */
  /** 后台任务完成通知的投递口（agent 建好后才有值；只有根 agent 的 job 会通知到这里）。 */
  let jobNotify: ((text: string) => void) | undefined;

  const baseTools = (s: Session) => {    const reg = defaultRegistry({
      shell: !args.noShell,
      // 完成通知只给根 agent（子代理的 job 属于子代理，不该往父级塞）
      ...((s.meta.depth ?? 0) === 0
        ? { onJobFinish: (job: Parameters<typeof formatJobNotification>[0], tail: string) => jobNotify?.(formatJobNotification(job, tail)) }
        : {}),
      shellPersistent: cfg.shellPersistent,
      shellJobs: cfg.shellJobs,
      shellProfile: cfg.shellProfile,
      cwd: cfg.cwd,
    });
    reg.add(createAnchorTool(s)).add(createRetractAnchorTool(s));
    // 任务清单：会话状态，写进日志（能力=工具存在）
    if (cfg.todo) reg.add(createTodoTool(s, { allowParallelInProgress: cfg.todoAllowParallelInProgress, emit: trace.emit }));
    // 计划模式：exit_plan_mode 只在计划模式激活时可用（工具常驻，运行时校验）
    if (cfg.planMode) reg.add(createExitPlanModeTool(s, { approvals, emit: trace.emit }));
    // 持久目标：状态在日志，自动续行由 driver 负责（只在主程序装配）
    if (cfg.goal) {
      for (const tool of createGoalTools(s, {
        runtime: goalRuntime,
        defaultMaxRounds: cfg.goalDefaultMaxRounds,
        blockedAfterRounds: cfg.goalBlockedAfterRounds,
        emit: trace.emit,
      })) {
        reg.add(tool);
      }
    }
    // 没有技能就不注册工具（能力=工具存在）
    if (skillSet.skills.length > 0) reg.add(createSkillTool({ skills: skillSet.skills, emit: trace.emit }));
    // 记忆工具：只要开了记忆就注册（空库时它们自己会说"还没有沉淀"，不需要预先判断）
    if (cfg.memory) {
      for (const tool of createMemoryTools({ dir: memoryDir })) reg.add(tool);
    }
    if (cfg.craft) {
      for (const tool of createCraftTools({ dir: memoryDir })) reg.add(tool);
    }
    /**
     * 联网工具：**必须放在 baseTools 里，不能只加给根 agent。**
     *
     * 曾经的 bug：这两个工具只注册到根注册表，而子代理是用 `baseTools(session)` 装配的，
     * 于是子代理**永远拿不到联网能力** —— 表现为"让它去调研，它只会一遍遍 list_dir"。
     *
     * 注意 `session: s`：每个子代理的 `web_fetch` 要检查**它自己**对话里出现过哪些 URL，
     * 而不是继承根会话的 URL 集合（否则子代理能抓一堆它自己没见过的链接）。
     */
    if (cfg.webSearch || cfg.webFetch) {
      const web = {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        session: s,
        emit: trace.emit,
        fetchMaxChars: cfg.webFetchMaxChars,
        searchMaxUses: cfg.webSearchMaxUses,
      };
      if (cfg.webSearch) reg.add(createWebSearchTool(web));
      if (cfg.webFetch) reg.add(createWebFetchTool(web));
    }
    // 外部工具（MCP）：和本地工具在同一个注册表里，循环看不出区别
    for (const tool of mcp.tools) reg.add(tool);
    // 语义诊断（LSP）：有配置才出现（能力=工具存在）
    if (lspManager?.hasServers) reg.add(createLspTool({ manager: lspManager, emit: trace.emit }));
    // 按需服务器：注册一个加载器，加载进来的工具只进**这个 agent** 的表
    for (const loader of mcp.pendingLoaders) {
      reg.add(
        createMcpLoaderTool({
          serverName: loader.serverName,
          client: loader.client,
          infos: loader.infos,
          risk: loader.risk,
          ...(loader.timeoutMs !== undefined ? { timeoutMs: loader.timeoutMs } : {}),
          ...(loader.breaker ? { breaker: loader.breaker } : {}),
          maxDescLen: loader.catalogDescriptionMaxLength,
          emit: trace.emit,
          loaded: () => reg.list().map((tool) => tool.name),
          register: (tool) => {
            try {
              reg.add(tool);
              return { ok: true };
            } catch (err) {
              return { ok: false, reason: err instanceof Error ? err.message : String(err) };
            }
          },
        }),
      );
    }
    return reg;
  };

  const hub = new SubagentHub({
    llm,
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
    retryPolicy: { maxRetries: cfg.llmMaxRetries, baseDelayMs: cfg.llmRetryBaseDelayMs, maxDelayMs: cfg.llmRetryMaxDelayMs },
    runtimeContext: cfg.runtimeContext,
    planModeStrict: cfg.planModeStrict,
    sandbox: {
      mode: cfg.sandboxMode,
      workspaceRoot: cfg.cwd,
      additionalWritableRoots: cfg.additionalWritableRoots,
      shellSandbox: cfg.sandboxShell,
    },
    policyName: cfg.policy,
    maxParallelToolCalls: cfg.maxParallelToolCalls,
    baseTools,
    // 子代理也用段位装配（每建一个子代理一份新注册表，再加 preset 的角色说明）
    systemPrompt: () => defaultSystemPromptRegistry({ images: cfg.attachments, browser: cfg.browserUse.enabled }),
    preamble,
    policy: policyByName(cfg.policy, cfg.cwd),
    approvals,
    emit: trace.emit,
    maxDepth: 1,
    maxConcurrent: 8,
    // 报告审核：默认开（跑偏的子代理不该原样污染父级判断）；`HARNESS_SUBAGENT_REVIEW=0` 关
    review: cfg.subagentReview,
    reportMaxChars: cfg.subagentReportChars,
  });

  const registry = baseTools(session);

  // 提问通道和审批通道是两条独立的路：审批是策略层要一个"是/否"，
  // 提问是模型自己要一段"内容"。同一份会话日志里，两者都只落非 surface 的审计事件。
  // CLI 是阻塞式：人就在终端前，所以前台窗口传 0（一直等）。
  // 答案以结构化 JSON 进工具结果，问题状态由日志投影折叠（不落审计事件）。
  if (questions) registry.add(createAskUserTool({ channel: questions, emit: trace.emit, waitMs: 0 }));
  // 联网工具已经在 baseTools 里注册过了（见那里的注释：子代理也要能联网）。
  // 这里**不能再注册一次** —— ToolRegistry.add 遇到重名会直接抛，启动即崩。

  const agent = new Agent({
    id: "lead",
    model: cfg.model,
    maxTokens: cfg.maxTokens,
    temperature: cfg.temperature,
    session,
    llm,
    registry,
    breaker: new Breaker({
      name: "llm",
      failureThreshold: cfg.breakerThreshold,
      cooldownMs: cfg.breakerCooldownMs,
    }),
    // 系统提示词：段位表；SYSTEM.md 存在时整段覆盖（部署级）
    systemPrompt: defaultSystemPromptRegistry({ images: cfg.attachments, browser: cfg.browserUse.enabled }),
    preamble,
    ...(systemPromptOverride ? { systemPromptOverride } : {}),
    // 记忆蒸馏：压缩把原文遮起来的那一刻，顺手蒸馏成 L1 候选（异步，不拖慢这一轮）
    ...(cfg.memory && cfg.memoryDistillOnCompact
      ? {
          onCompacted: (info: { session: Session; shadowedSeqs: number[]; regions: number }) => {
            const messages: Message[] = [];
            for (const seq of info.shadowedSeqs) {
              const event = info.session.log[seq];
              if (!event) continue;
              const m = info.session.deriveEventMessage(event);
              if (m) messages.push(m);
            }
            if (messages.length === 0) return;
            const start = info.shadowedSeqs[0];
            const end = info.shadowedSeqs[info.shadowedSeqs.length - 1];
            // fire-and-forget：蒸馏失败只是少记几条，绝不影响对话
            void distill({
              messages,
              sourceSeqs: [{ session: info.session.id, start, end }],
              llm,
              model: cfg.model,
              dir: memoryDir,
              role: "team",
              autoL2: cfg.memoryAutoL2,
              l2MinFacts: cfg.memoryL2MinFacts,
              emit: trace.emit,
            }).catch((err: unknown) => {
              stdout.write(dim(`  记忆蒸馏失败（不影响对话）：${err instanceof Error ? err.message : String(err)}\n`));
            });
          },
        }
      : {}),
    runner: new ToolExecutor(registry, {
      maxParallelToolCalls: cfg.maxParallelToolCalls,
      emit: trace.emit,
    }),
    policy: policyByName(cfg.policy, cfg.cwd),
    approvals,
    emit: trace.emit,
    maxStepsPerTurn: cfg.maxStepsPerTurn,
    contextBudget: cfg.contextBudget,
    compactThreshold: cfg.compactThreshold,
    compactKeepLast: cfg.compactKeepLast,
    pruneThreshold: cfg.toolResultPruneThreshold,
    pruneHeadChars: cfg.pruneHeadChars,
    pruneTailChars: cfg.pruneTailChars,
    repeatThresholds: cfg.repeatThresholds,
    repeatPreviewChars: cfg.repeatPreviewChars,
    retryPolicy: { maxRetries: cfg.llmMaxRetries, baseDelayMs: cfg.llmRetryBaseDelayMs, maxDelayMs: cfg.llmRetryMaxDelayMs },
    runtimeContext: cfg.runtimeContext,
    planModeStrict: cfg.planModeStrict,
    leadCoordinator: cfg.leadCoordinator,
    sandbox: {
      mode: cfg.sandboxMode,
      workspaceRoot: cfg.cwd,
      additionalWritableRoots: cfg.additionalWritableRoots,
      shellSandbox: cfg.sandboxShell,
    },
    policyName: cfg.policy,
  });

  // agent 建好后接上通知口：后台任务结束时以 follow-up 消息投递（source=job）
  jobNotify = (text) => {
    void agent.deliver(text, "job");
  };

  // 委派工具必须在 agent 建好之后注册：它需要 owner 引用来记录父级
  registry.add(createSubagentTool(hub, agent, "subagent"));
  registry.add(createSubagentTool(hub, agent, "subagent_fork"));
  // 中途干预：给运行中的子代理追加消息 / 单独中止它
  registry.add(createSendMessageTool(hub));
  registry.add(createInterruptAgentTool(hub));

  /**
   * 长期员工（staff_*）：和子代理是两套东西。
   *
   * - 员工有独立会话/日志/记忆，跨轮存活；空闲时不烧 token；
   * - 只有员工自己决定汇报（staff_report）时才给 leader 发消息，宿主不自动转发；
   * - 默认关闭：cfg.staff.enabled=true（config.json 或 HARNESS_STAFF=1）才注册工具与纪律段。
   */
  // 团队任务库：和 staff 同开关（没有员工就没有 worker）。任务落 sessions/team/tasks/。
  const taskStore = cfg.staff.enabled
    ? new TaskStore({ emit: trace.emit, defaultLeaseMs: cfg.staff.leaseMs })
    : undefined;

  const staffRuntime = cfg.staff.enabled
    ? new StaffRuntime({
        cfg,
        llm,
        emit: trace.emit,
        memoryDir,
        maxMembers: cfg.staff.maxMembers,
        reportMaxChars: cfg.staff.reportMaxChars,
        ...(taskStore ? { taskStore } : {}),
        deliverToLeader: (text, source, targetSessionId) => {
          // CLI 是单进程单 leader：员工 reportTo 指向别的会话时无法跨会话投递，
          // 但仍然投给当前 leader（至少不丢），并在终端说明。
          if (targetSessionId && targetSessionId !== session.id) {
            stdout.write(dim(`\n[员工汇报的目标会话 ${targetSessionId} 不是当前会话；CLI 单进程，已投给当前 leader]\n`));
          }
          // leader 正在跑：入队，下一个 preStep 领取（不打断当前轮）。
          // 空闲：`deliver()` 会就地开一轮 —— 这是 loop 支持的路径，且它自己会判断 `running`，
          // 不会和 REPL 的 `run()` 并发写同一条会话（并发时它只入队）。
          //
          // 之前这里是 `if (!agent.isRunning) return false`，消息只堆在 pendingReports 里，
          // 而 CLI 的 REPL 一直阻塞在 rl.question()，根本没有消费点 —— 员工汇报等于石沉大海。
          void agent
            .deliver(text, source)
            .then((reason) => {
              if (!reason) return; // 已入队（leader 正在跑），下个 preStep 会领取
              stdout.write(dim(`\n[员工汇报已送达 leader · ${reason.kind}]\n`));
              printStats();
            })
            .catch((err: unknown) => {
              stdout.write(paint("31", `  员工汇报唤醒 leader 失败：${err instanceof Error ? err.message : String(err)}\n`));
            });
          return true;
        },
      })
    : undefined;
  if (staffRuntime) {
    for (const tool of staffRuntime.leaderTools()) registry.add(tool);
  }
  // 任务派发器：leader 只写任务，宿主负责把任务投给空闲员工（分层见 research/mod-plan/06）
  const dispatcher =
    staffRuntime && taskStore
      ? new TaskDispatcher({
          store: taskStore,
          workers: staffRuntime.workerPool(),
          emit: trace.emit,
          notifyLeader: (text) => staffRuntime.queueLeaderNotice(text),
          leaseMs: cfg.staff.leaseMs,
          stallMs: cfg.staff.stallMs,
          tickMs: cfg.staff.tickMs,
          log: (line) => {
            if (!args.quiet) stdout.write(dim(`  ${line}\n`));
          },
        })
      : undefined;
  if (dispatcher && staffRuntime) {
    staffRuntime.setDispatcher(dispatcher);
    dispatcher.start();
  }
  // 触发层（阶段 A）：文件投递箱 / webhook / 定时器 → 任务板 → 派发器 → 员工。
  const triggerService =
    cfg.triggers.enabled && taskStore && staffRuntime
      ? new TriggerService({
          taskStore,
          kick: () => dispatcher?.kick(),
          emit: trace.emit,
          maxEventsPerMinute: cfg.triggers.maxEventsPerMinute,
          pollMs: cfg.triggers.pollMs,
          timerTickMs: cfg.triggers.timerTickMs,
          log: (line) => {
            if (!args.quiet) stdout.write(dim(`  ${line}\n`));
          },
        })
      : undefined;
  if (triggerService) {
    triggerService.start();
    for (const tool of createTriggerTools(triggerService)) registry.add(tool);
  }

  /**
   * workflow 的执行前闸门：**用户必须先知道要跑多少、烧多少**。
   *
   * - `-y` 或 policy=allow：只打印计划，直接跑
   * - 交互环境：走审批通道，用户看到阶段/数量/预估 token 后再决定
   * - 非交互且未授权：**拒绝**（不知情的批量执行是最贵的坑）
   */
  registry.add(
    createWorkflowTool({
      hub,
      owner: agent,
      emit: trace.emit,
      limits: {
        maxConcurrent: cfg.workflowMaxConcurrent,
        maxAgents: cfg.workflowMaxAgents,
        tokensPerAgent: cfg.workflowTokensPerAgent,
        timeoutMs: cfg.workflowTimeoutMs,
      },
      confirm: async (plan) => {
        if (args.yes || cfg.policy === "allow" || isTrustPolicy(cfg.policy)) {
          return { approved: true, reason: "已授权（-y / policy=allow / policy=trust）" };
        }
        if (!stdin.isTTY) return { approved: false, reason: "非交互环境未授权：请加 -y 或 policy=allow" };
        return approvals.ask({
          name: "workflow",
          risk: "exec",
          input: {
            phases: plan.phases,
            expectedAgents: plan.expectedAgents,
            estimateTokens: plan.estimateTokens,
          },
          reason: plan.reason,
        });
      },
    }),
  );

  const header = () => {
    const tag = resumed ? yellow("继续") : green("新建");
    stdout.write(
      `${dim("─".repeat(58))}\n` +
        `${bold("session")} ${cyan(session.id)} ${tag} ` +
        `${dim(`model=${cfg.model} policy=${cfg.policy} cwd=${cfg.cwd}`)}\n`,
    );
  };

  const printStats = () => {
    const s = session.stats();
    const m = agent.meterReport;
    stdout.write(
      dim(
        `  日志 ${s.logLength} 条 · surface ${s.nodeCount} 节点 · 投影 ${s.derivedCount} 条 · ` +
          `替换 ${s.replaceGeneration} 次 · 压缩 ${agent.stats.compactions} 次 · 锚点 ${session.activeAnchors().length} 条 · ` +
          `${agent.stats.steps} 步 · ↑${agent.stats.usage.input} ↓${agent.stats.usage.output} tokens\n`,
      ),
    );
    if (m.samples > 0 || m.lastInput > 0) {
      const b = agent.contextBreakdown;
      stdout.write(
        dim(
          `  ctx ${m.lastInput}/${m.budget} tok（${(m.pressure * 100).toFixed(0)}%）· ` +
            `峰值 ${m.peakInput} · 学习系数 CJK ${m.wCjk.toFixed(2)} / 其余 ${m.wOther.toFixed(3)}（${m.samples} 样本）\n`,
        ),
      );
      stdout.write(
        dim(
          `  构成 ≈ system ${b.system} / tools ${b.tools} / messages ${b.messages} = ${b.total} tok` +
            `${m.envelopeHits > 0 ? ` · envelope 复用 ${m.envelopeHits} 次` : ""}\n`,
        ),
      );
    }
  };

  // 图片只随**第一条**用户消息发出（REPL 里后续输入不再重复带图）
  let imagesPending = initialImages.length > 0;
  const takeImages = (): ImageMeta[] => {
    if (!imagesPending) return [];
    imagesPending = false;
    return initialImages;
  };

  // 进程级兜底（课件七层里的第 6 层）：漏网的未捕获异常只作废这一轮，不杀进程。
  // 注意这**不是免死金牌** —— 它只保证日志和会话还在；真正的修复仍然要回到那条栈。
  let activeController: AbortController | undefined;
  let fatalSeen = false;
  installProcessGuards({
    log: (line) => stdout.write(`${paint("31", line)}\n`),
    onFatal: (err, kind) => {
      fatalSeen = true;
      stdout.write(paint("31", `  ⚠ 内部异常已拦下（${kind}），这一轮作废，进程继续。\n`));
      activeController?.abort(`内部异常（${kind}）：${err.message}`);
    },
  });

  // 初始化图片：--image 一次性读入（CLI 一次性/REPL 首条）
  const run = async (input: string) => {
    // 人工发起的一轮：刷新跨进程活动打点（后台 Web 宿主的 requireIdle 靠它判断在场）
    markHumanActivity("cli:run");
    rememberActiveSessionForSchedule(session);
    // 每次运行一个独立的取消控制器：Ctrl+C 中止当前这一轮（workflow 也会被一并取消）
    const controller = new AbortController();
    activeController = controller;
    const onSigint = () => controller.abort("用户中断（Ctrl+C）");
    process.once("SIGINT", onSigint);
    agent.setSignal(controller.signal);
    // leader 空闲期间员工汇报可能积压：本轮开始前先塞进去（preload 不额外开轮，避免并发写同一会话）
    if (staffRuntime) {
      for (const report of staffRuntime.takePendingReports()) agent.preloadDelivery(report, "staff");
    }
    let reason;
    try {
      // 有 goal 时由 driver 接管：首轮是用户提示，之后按"仍 active + 已武装 + 有轮次"自动续行。
      // driver 只在轮次之间决定是否继续；信号中止时 shouldContinue 为 false。
      if (cfg.goal) {
        const driven = await driveToGoal(agent, session, goalRuntime, input, {
          emit: trace.emit,
          shouldContinue: () => !controller.signal.aborted,
          maxRoundsPerRun: cfg.goalMaxRoundsPerRun,
          firstOptions: { images: takeImages() },
        });
        reason = driven.reason;
        if (driven.stopped === "round-limit") {
          stdout.write(yellow("  goal 自动续行轮次已用尽，已记为 blocked（round-limit）\n"));
        } else if (driven.stopped === "run-cap") {
          stdout.write(yellow(`  goal 还有未完成轮次，但本次运行已到续行上限（${cfg.goalMaxRoundsPerRun} 轮），目标保持 active\n`));
        }
      } else {
        reason = await agent.run(input, { images: takeImages() });
      }
    } finally {
      process.removeListener("SIGINT", onSigint);
      agent.setSignal(undefined);
      activeController = undefined;
    }
    if (reason.kind === "error") stdout.write(paint("31", `  本轮出错：${reason.message}\n`));
    // 父级可能已经收轮，但子代理还在跑。等它们全部结算完 ——
    // 其间每完成一个都会唤醒父级的新一轮，输出会在等待期间继续打印。
    if (hub.activeCount > 0) {
      stdout.write(dim(`  父级已收轮，等待 ${hub.activeCount} 个子代理…\n`));
      await hub.idle();
    }
    // 员工是长期成员：CLI 会话结束前等它们把当前一轮跑完，避免留下半截日志。
    if (staffRuntime) {
      const busy = staffRuntime.list().filter((e) => e.status === "working").length;
      if (busy > 0) {
        stdout.write(dim(`  等待 ${busy} 个员工完成当前轮…\n`));
        await staffRuntime.idle();
      }
    }
  };

  // --plan：以计划模式开始（只读调研 → 提交计划待批准）
  if (args.plan && cfg.planMode) appendPlanMode(session, { active: true });

  /** 员工在 leader 收轮之后才送达的汇报：打印出来，别让它在进程退出时丢掉。 */
  const flushStaffReports = () => {
    if (!staffRuntime) return;
    for (const report of staffRuntime.takePendingReports()) {
      stdout.write(dim(`\n[员工汇报 · 未转达给 leader]\n${report}\n`));
    }
  };

  // ── 一次性 ──
  if (args.prompt) {
    header();
    try {
      await run(args.prompt);
    } finally {
      flushStaffReports();
      dispatcher?.stop();
      triggerService?.stop();
      (approvals as StdinApprovalChannel).close?.();
      questions?.close();
      await Promise.all(mcp.clients.map((c) => c.close().catch(() => {})));
      await closeAllShellSessions();
      await closeAllJobRegistries();
      await closeAllLspManagers();
      printStats();
    }
    // 拦下过内部异常 = 这次运行不可信，退出码要说实话（脚本能据此判断）
    if (fatalSeen) process.exitCode = 1;
    return;
  }

  // ── 交互 ──
  // 进程退出时收尾 MCP 子进程（REPL 的退出路径有多条：/exit、EOF、Ctrl+C）
  process.once("exit", () => {
    for (const client of mcp.clients) void client.close();
    void closeAllShellSessions();
    void closeAllJobRegistries();
    void closeAllLspManagers();
  });
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
  header();
  stdout.write(dim("输入任务；/help 看命令，/exit 退出\n\n"));

  for (;;) {
    let line: string;
    try {
      line = await rl.question(yellow("› "));
    } catch {
      break;
    }
    const input = line.trim();
    if (!input) continue;

    if (input.startsWith("/")) {
      const [cmd, ...rest] = input.slice(1).split(/\s+/);
      switch (cmd) {
        case "exit":
        case "quit":
          rl.close();
          dispatcher?.stop();
          triggerService?.stop();
          flushStaffReports();
          (approvals as StdinApprovalChannel).close?.();
          questions?.close();
          printStats();
          stdout.write(dim("bye\n"));
          return;
        case "sandbox": {
          const arg = rest.join(" ").trim();
          const { SANDBOX_MODES, appendSessionMode, sandboxModeForPolicy } = await import("./core/sandbox.ts");
          const current = sandboxModeForPolicy(cfg.policy, session.log, cfg.sandboxMode);
          if (!arg) {
            stdout.write(dim(`  当前沙箱模式：${current}（/sandbox <read-only|workspace-write|danger-full-access> 切换）\n`));
            if (isTrustPolicy(cfg.policy)) {
              stdout.write(dim("  policy=trust 时沙箱恒为 danger-full-access，切换会被策略盖住\n"));
            }
            continue;
          }
          if (!SANDBOX_MODES.includes(arg as never)) {
            stdout.write(dim(`  无效模式：${arg}\n`));
            continue;
          }
          appendSessionMode(session, arg as never);
          stdout.write(dim(`  沙箱模式已切到 ${arg}（写进会话日志，回放保留）\n`));
          if (isTrustPolicy(cfg.policy)) {
            stdout.write(yellow("  注意：当前 policy=trust，生效模式仍是 danger-full-access\n"));
          }
          continue;
        }
        case "plan": {
          if (!cfg.planMode) {
            stdout.write(dim("  计划模式未启用（planMode=false）\n"));
            continue;
          }
          const arg = rest.join(" ").trim();
          if (arg === "off" || arg === "exit") {
            appendPlanMode(session, { active: false });
            stdout.write(dim("  已退出计划模式\n"));
            continue;
          }
          const state = readPlanMode(session.log);
          if (!state.active) {
            appendPlanMode(session, { active: true, ...(state.plan ? { plan: state.plan } : {}) });
            stdout.write(dim("  已进入计划模式：只读调研；完成后调用 exit_plan_mode 提交计划\n"));
          } else if (!arg) {
            stdout.write(dim("  已在计划模式（/plan off 退出；/plan <消息> 带任务继续规划）\n"));
          }
          if (arg) await run(arg);
          continue;
        }
        case "tools":
          for (const t of registry.list()) {
            stdout.write(`  ${bold(t.name)} ${dim("[" + t.risk + "]")} ${t.description.slice(0, 66)}\n`);
          }
          continue;
        case "prompt": {
          const info = agent.systemPromptInfo;
          if (!info) {
            stdout.write(dim("  当前没有启用段位装配（可能是 SYSTEM.md 覆盖或未配置）\n"));
            continue;
          }
          stdout.write(`  ${bold("系统提示词")} ${dim(`${info.sections.length} 段 · ${info.text.length} 字符 · hash=${info.hash} · 准入 ${info.admissions} 次`)}\n`);
          for (const s of info.sections) {
            stdout.write(`  ${dim(String(s.order).padStart(3))}  ${s.id}  ${dim(`${s.chars} 字符`)}\n`);
          }
          stdout.write(dim("  ── 全文 ──\n"));
          for (const line of info.text.split(/\r?\n/)) stdout.write(`  ${line}\n`);
          continue;
        }
        case "stats":
          printStats();
          for (const k of ["turns", "steps", "toolCalls", "compactions", "llmRetries"] as const) {
            stdout.write(`  ${k}=${agent.stats[k]}\n`);
          }
          continue;
        case "surface":
          for (const l of session.describeSurface()) stdout.write(l + "\n");
          continue;
        case "anchors": {
          const anchors = session.activeAnchors();
          if (anchors.length === 0) {
            stdout.write(dim("  没有生效的锚点\n"));
          } else {
            for (const a of anchors) {
              stdout.write(`  ${bold("seq=" + a.seq)} ${a.content}${a.reason ? dim(`（${a.reason}）`) : ""}\n`);
            }
          }
          const retracted = session.log.filter((e) => e.type === "anchor/retract");
          if (retracted.length > 0) {
            stdout.write(dim(`  已撤回 ${retracted.length} 条：\n`));
            for (const r of retracted) {
              stdout.write(dim(`    seq=${r.data.seq} ← ${r.data.reason}\n`));
            }
          }
          continue;
        }
        case "agents": {
          const list = hub.list();
          if (list.length === 0) stdout.write(dim("  没有活跃的子代理\n"));
          else for (const a of list) stdout.write(`  ${bold(a.name)} ${dim(a.running ? "running" : "inactive")}\n`);
          continue;
        }
        case "staff": {
          if (!staffRuntime) {
            stdout.write(dim('  员工未启用：config.json 里设置 "staff": {"enabled": true}，或 HARNESS_STAFF=1\n'));
            continue;
          }
          const sub = rest[0] ?? "";
          if (!sub || sub === "list") {
            const rows = staffRuntime.list();
            if (rows.length === 0) {
              stdout.write(dim("  还没有员工（/staff hire <名字> <角色> [第一件事]）\n"));
            } else {
              for (const e of rows) {
                stdout.write(
                  `  ${bold(e.name)} ${dim(`(${e.id} · ${e.roleLabel} · ${e.status})`)}` +
                    `${e.currentTask ? dim(`  ${e.currentTask}`) : ""}\n`,
                );
              }
            }
            continue;
          }
          if (sub === "hire") {
            const [name, role, ...brief] = rest.slice(1);
            if (!name || !role) {
              stdout.write(dim("  用法：/staff hire <名字> <角色> [第一件事]（角色：research/dev/general/explore/plan/sales）\n"));
              continue;
            }
            const r = staffRuntime.hire({ name, role, ...(brief.length > 0 ? { brief: brief.join(" ") } : {}) });
            stdout.write(
              r.ok
                ? green(`  已雇佣 ${r.employee.name}（${r.employee.roleLabel} · 会话 ${r.employee.sessionId}）\n`)
                : paint("31", `  雇佣失败：${r.error}\n`),
            );
            continue;
          }
          if (sub === "say" || sub === "msg") {
            const [name, ...text] = rest.slice(1);
            if (!name || text.length === 0) {
              stdout.write(dim("  用法：/staff say <名字> <任务>\n"));
              continue;
            }
            const r = staffRuntime.send(name, text.join(" "));
            stdout.write(r.ok ? green(`  ${r.message}\n`) : paint("31", `  ${r.message}\n`));
            continue;
          }
          if (sub === "fire" || sub === "retire") {
            const name = rest[1];
            if (!name) {
              stdout.write(dim("  用法：/staff fire <名字>\n"));
              continue;
            }
            const r = staffRuntime.retire(name);
            stdout.write(r.ok ? green(`  ${r.message}\n`) : paint("31", `  ${r.message}\n`));
            continue;
          }
          stdout.write(dim("  用法：/staff [list|hire|say|fire] …\n"));
          continue;
        }
        case "tasks": {
          if (!taskStore) {
            stdout.write(dim('  任务板未启用：需要 config.json 的 "staff": {"enabled": true}\n'));
            continue;
          }
          const rows = taskStore.list();
          if (rows.length === 0) {
            stdout.write(dim("  任务板是空的（leader 会用 task_create 写任务）\n"));
          } else {
            for (const t of rows.slice(0, 30)) {
              const icon =
                t.status === "completed" ? "✅" : t.status === "working" ? "🔨" : t.status === "dead" ? "💀" : t.status === "pending" ? "⏳" : "•";
              stdout.write(
                `  ${icon} ${bold(t.id)} ${dim(`[${t.status}]`)} ${t.title}` +
                  `${t.ownerName ? dim(` → ${t.ownerName}`) : ""}${t.attempts > 0 ? dim(` (${t.attempts}/${t.maxAttempts})`) : ""}\n`,
              );
            }
          }
          continue;
        }
        case "triggers": {
          if (!triggerService) {
            stdout.write(dim('  触发层未启用：需要 staff.enabled=true 且 triggers.enabled=true\n'));
            continue;
          }
          const events = triggerService.listEvents(15);
          const timers = triggerService.listTimers();
          stdout.write(`  ${bold("定时生产者")} ${dim(`${timers.length} 个`)}\n`);
          for (const t of timers) {
            stdout.write(`    ${t.enabled ? "⏰" : "⏸"} ${t.id} ${t.title} ${dim(`next=${t.nextAt} fired=${t.firedCount}`)}\n`);
          }
          stdout.write(`  ${bold("最近触发")} ${dim(`${events.length} 条`)}\n`);
          for (const e of events) {
            const icon = e.status === "routed" ? "✅" : e.status === "ignored" ? "⛔" : e.status === "failed" ? "⚠️" : "•";
            stdout.write(
              `    ${icon} ${e.id} ${dim(`[${e.status}]`)} ${e.source}/${e.kind} ${e.receivedAt.slice(11, 19)}` +
                `${e.taskId ? dim(` → ${e.taskId}`) : ""}${e.reason ? dim(` · ${e.reason}`) : ""}\n`,
            );
          }
          continue;
        }
        case "chapter": {
          const id = rest[0];
          if (!id) {
            stdout.write(dim("  用法：/chapter <旧会话 id>（从旧会话 handoff 开新章节，旧会话不删）\n"));
            continue;
          }
          try {
            const old = Session.load(id);
            const chapter = Session.createChapter(old);
            stdout.write(
              `  已创建章节 ${bold(chapter.id)}（chapterOf=${id}，${chapter.logLength} 条事件）。\n` +
                dim(`  可继续用 /archive ${id} 归档旧章节的封存段。\n`),
            );
          } catch (err) {
            stdout.write(`  创建章节失败：${err instanceof Error ? err.message : String(err)}\n`);
          }
          continue;
        }
        case "archive": {
          const id = rest[0];
          if (!id) {
            stdout.write(dim("  用法：/archive <会话 id>（把该会话已封存段 gzip 冷归档）\n"));
            continue;
          }
          try {
            const session = Session.load(id);
            const before = session.segmentManifest.segments.length;
            const result = session.archiveSegments();
            stdout.write(
              `  已归档 ${bold(id)}：${result.archived}/${before} 段，` +
                `${Math.round(result.bytesBefore / 1024)}KB → ${Math.round(result.bytesAfter / 1024)}KB\n`,
            );
          } catch (err) {
            stdout.write(`  归档失败：${err instanceof Error ? err.message : String(err)}\n`);
          }
          continue;
        }
        case "sessions": {
          const staffSessions = new Set(readRegistry().employees.map((e) => e.sessionId));
          for (const r of Session.list()) {
            if (staffSessions.has(r.id)) continue;
            stdout.write(`  ${cyan(r.id)} ${dim(r.updatedAt)} ${r.preview}\n`);
          }
          continue;
        }
        case "policy":
          if (rest[0]) {
            const next = normalizePolicyName(rest[0]);
            if (!next) {
              stdout.write(dim(`  无效策略：${rest[0]}（readonly / ask / allow / trust）\n`));
              continue;
            }
            cfg.policy = next;
            // 名字和 Policy 函数一起换：trust 档的沙箱放开按当前策略名判断（见 core/loop.ts）
            agent.setPolicy(policyByName(next, cfg.cwd), next);
            stdout.write(green(`  policy → ${next}\n`));
            if (isTrustPolicy(cfg.policy)) {
              stdout.write(yellow("  ⚠ 完全信任：沙箱已放开到 danger-full-access（本机任意路径可读写删改）\n"));
            } else {
              stdout.write(dim("  沙箱回到会话模式（/sandbox 查看；trust 的放开已撤销）\n"));
            }
          } else {
            stdout.write(`  policy=${cfg.policy}\n`);
          }
          continue;
        case "model":
          if (rest[0]) {
            cfg.model = rest[0];
            (agent as unknown as { reqCfg: { model: string } }).reqCfg.model = rest[0];
            stdout.write(green(`  model → ${rest[0]}\n`));
          } else {
            stdout.write(`  model=${cfg.model}\n`);
          }
          continue;
        case "help":
          printHelp();
          continue;
        default:
          stdout.write(dim(`未知命令 /${cmd}\n`));
          continue;
      }
    }

    try {
      await run(input);
    } catch (err) {
      stdout.write(paint("31", `运行异常：${(err as Error).message}\n`));
    }
    stdout.write("\n");
  }
  rl.close();
}

main().catch((err) => {
  process.stderr.write(`致命错误：${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
