/**
 * 配置：config.json 为底，环境变量覆盖。
 */

import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT, SESSIONS_DIR } from "../core/paths.ts";
import { normalizeThresholds } from "../core/repeat-guard.ts";
import type { McpServerConfig } from "../mcp/client.ts";
import type { LspServerConfig } from "../lsp/client.ts";

export const ROOT = PROJECT_ROOT;
export { SESSIONS_DIR };

export interface Config {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  temperature: number;
  /** 单轮最大步数，防失控。0 表示不限制（真实 DSH 就没有内置预算）。 */
  /** 单轮最大步数；0 = 不限（对齐官方：DSH 无此配置，Claude maxTurns 不传即不限） */
  maxStepsPerTurn: number;
  /** 同一批次里最多同时跑几个工具调用。1 = 完全串行。 */
  maxParallelToolCalls: number;
  /** 上下文占预算多少比例时触发压缩。 */
  compactThreshold: number;
  /** 压缩时保留最近多少条节点原文。 */
  compactKeepLast: number;
  /** 工具结果超过多少个 Unicode 码点就在压缩前剪枝；0 = 关闭。 */
  toolResultPruneThreshold: number;
  /** 剪枝保留的头部码点数（默认 4096，与官方 4:1 偏头一致） */
  pruneHeadChars: number;
  /** 剪枝保留的尾部码点数（默认 1024） */
  pruneTailChars: number;
  /** 重复调用保护：连续相同调用的提醒阈值（升序、>=2）。空数组 = 关闭。 */
  repeatThresholds: number[];
  /** 重复提醒里参数预览的最大字符数（检测始终用完整参数） */
  repeatPreviewChars: number;
  /** LLM 请求重试策略：首次失败后最多再试几次（0 = 不重试）。 */
  llmMaxRetries: number;
  /** 首次重试的退避毫秒数（之后指数增长）。 */
  llmRetryBaseDelayMs: number;
  /** 单次退避上限；也是判定 provider `Retry-After` 是否可接受的门槛。 */
  llmRetryMaxDelayMs: number;
  /**
   * LLM 请求的**空闲超时**（毫秒）：多久没收到任何数据就放弃这次请求。
   *
   * 为什么是"空闲"而不是"总时长"：大模型生成本来就可能跑几分钟，
   * 拿总时长当上限会把正常的长回答砍掉；而"卡住"的特征恰恰是**一个字节都不再来**。
   * 0 = 关闭（不推荐：模型挂住就只能人肉 Ctrl+C）。
   */
  llmIdleTimeoutMs: number;
  /**
   * 熔断器：连续失败多少次就打开（0 = 关闭）。
   *
   * 覆盖两类下游：**LLM 请求**（只数可重试码）与**MCP 服务器**（只数传输层失败）。
   * 阈值语义是"连续"——中间成功一次就清零。
   */
  breakerThreshold: number;
  /** 熔断打开后多久允许重试（毫秒）。 */
  breakerCooldownMs: number;
  /**
   * 子代理报告审核：转交给父级之前先审一遍（默认 true）。
   *
   * 关掉它，子代理的结论会**原样**进父级判断——跑偏的子代理会直接污染下一步。
   * 打开后每个完成的子代理多花一次小调用（只喂任务 + 报告）。
   */
  subagentReview: boolean;
  /**
   * 子代理报告转交父级时，正文最多带多少字符（0 = 不限），默认 12000。
   *
   * 超出部分不会丢：完整报告落盘到 `sessions/subagent-output/`，
   * 通知里给出路径 + 子代理会话 id。
   */
  subagentReportChars: number;
  /** 是否把运行时上下文（时间/工作目录/策略）注入请求末尾。默认 true。 */
  runtimeContext: boolean;
  /** 是否给模型 `ask_user` 工具（真的会停下来等人回答）。默认 true。 */
  askUser: boolean;
  /**
   * 提问的**前台窗口**（毫秒）：到点后工具返回 pending，问题仍然可以回答。
   * 0 = 一直等（CLI 就是这么用的：人就在终端前）。
   */
  askUserWaitMs: number;
  /** 是否注册 `web_search`（联网搜索；搜索本身只花 token）。默认 true。 */
  webSearch: boolean;
  /** 是否注册 `web_fetch`（抓网页；按成功请求计费）。默认 true。 */
  webFetch: boolean;
  /** 一次抓取最多保留多少字符。 */
  webFetchMaxChars: number;
  /** 一次搜索最多让服务端搜几次（对应服务端工具的 max_uses）。 */
  webSearchMaxUses: number;
  /** 是否注入项目规则（工作目录及其祖先里的 AGENTS.md）。默认 true。 */
  instructions: boolean;
  /** 规则总量上限（字符）；超了先丢最外层。 */
  instructionsMaxChars: number;
  /** 是否发现并使用 `skills/` 目录里的技能。默认 true。 */
  skills: boolean;
  /** 是否连接 MCP 服务器（外部工具）。默认 true；`HARNESS_MCP=0` 关掉。 */
  mcp: boolean;
  /** shell 是否用**持久会话**（cd/变量活过调用）。默认 true；`HARNESS_SHELL_PERSISTENT=0` 回到一次性。 */
  shellPersistent: boolean;
  /** shell 启动时加载用户 profile 吗：`none`（默认，干净可复现）/ `user`（像用户终端）。 */
  shellProfile: "none" | "user";
  /** 是否提供后台任务（job_list / job_output / job_kill + run_in_background）。默认 true。 */
  shellJobs: boolean;
  /** 是否启用图片附件（read_file 读图 / 消息附图）。默认 true。 */
  attachments: boolean;
  /** 单张图片**原始字节**上限（默认 3.75MB：base64 后约 5MB，正是 API 硬限制）。 */
  attachmentMaxBytes: number;
  /** 图片单边像素上限（默认 2000）。 */
  attachmentMaxDimension: number;
  /** 单条消息最多几张图（默认 20）。 */
  attachmentMaxImagesPerMessage: number;
  /** 是否提供语义诊断（lsp_diagnostics）。默认 true；没有配置服务器时工具不会出现。 */
  lsp: boolean;
  /** 是否提供任务清单工具（todo_write）。默认 true。 */
  todo: boolean;
  /** 是否允许多个 todo 同时 in_progress（DSH 的部署策略；默认 false = 单一进行中）。 */
  todoAllowParallelInProgress: boolean;
  /** 是否提供持久目标（goal 工具 + 自动续行）。默认 true。 */
  goal: boolean;
  /** 创建 goal 时的默认续行上限（DSH 默认 256）。 */
  goalDefaultMaxRounds: number;
  /** 自动轮里 blocked 前至少要先跑够几轮（DSH tool-goal 默认 3）。 */
  goalBlockedAfterRounds: number;
  /** 单次运行最多自动续行几轮（花费保护；默认 8）。 */
  goalMaxRoundsPerRun: number;
  /** 是否提供计划模式（--plan / /plan / exit_plan_mode）。默认 true。 */
  planMode: boolean;
  /** 计划模式下是否硬性只读（默认 true；false = DSH 的软引导行为）。 */
  planModeStrict: boolean;
  /**
   * 长期记忆（L3 身份 / L2 场景 / L1 原子）。
   *
   * 默认 **true**：记忆是"不迷失"的基础设施，关掉它助手会退化成一次性问答。
   * 但记忆库为空时不会有任何注入与工具副作用（空库 = 什么都不做）。
   */
  memory: boolean;
  /** 记忆目录（默认 <项目根>/memory；HARNESS_MEMORY_DIR 可覆盖）。 */
  memoryDir: string;
  /** L3 身份画像注入上限（字符）；超出的部分不注入，避免画像无限膨胀。 */
  memoryL3MaxChars: number;
  /** 压缩发生时是否自动蒸馏 L1 原子记忆（候选池，待审）。默认 false，先手跑一段再开。 */
  memoryDistillOnCompact: boolean;
  /** 沙箱模式（对齐 DSH：默认 read-only）。 */
  sandboxMode: "read-only" | "workspace-write" | "danger-full-access";
  /** 额外可写目录（workspace-write 下） */
  additionalWritableRoots: string[];
  /** shell 是否必须沙箱；false = 显式选择非沙箱 shell（DSH 挂 bash-local 的选择） */
  sandboxShell: boolean;
  /**
   * 浏览器操作（1.6）：对齐 DSH —— 不自己实现，接一个浏览器 MCP 提供方（Playwright MCP）。
   * 默认**关闭**：首次启动要 npx 下载包，不能替用户决定。
   */
  browserUse: {
    enabled: boolean;
    provider: "playwright";
    mode: "launch" | "attach";
    headless: boolean;
    executablePath?: string;
    browser?: string;
    endpoint?: string;
    toolCallTimeoutMs?: number;
  };
  /** 语言服务器表：名字 → { command, args?, extensions, languageId?, rootMarkers?, timeoutMs? }。 */
  lspServers: Record<string, LspServerConfig>;
  /** MCP 服务器表：名字 → 启动方式（stdio）。 */
  mcpServers: Record<string, McpServerConfig>;
  /** workflow：agent() 的最大并发 */
  workflowMaxConcurrent: number;
  /** workflow：单次运行最多起多少个子代理 */
  workflowMaxAgents: number;
  /** workflow：单个子代理的粗略 token 估计（成本预告用） */
  workflowTokensPerAgent: number;
  /** workflow：整段脚本的墙钟上限 */
  workflowTimeoutMs: number;
  /** 上下文预算（token 估算值）。 */
  /** 上下文预算（token 估算）；对齐 DSH 的 DEFAULT_CONTEXT_WINDOW=1_000_000 / deepseek-flash 的 1_048_576 */
  contextBudget: number;
  /** 工具策略名：readonly / ask / allow / trust（默认 ask；trust 会强制把沙箱抬到 danger-full-access） */
  policy: string;
  cwd: string;
}

/**
 * 解析重复调用保护的阈值环境变量。
 *
 * `3,5,8` → `[3,5,8]`；`off` / `none` / `disabled` / 空串 → `[]`（关闭）。
 * 为什么需要关键字：Windows 上把环境变量设成空串等价于删掉它，
 * 光靠空串分不出"我要关闭"和"我没设"。
 */
function parseThresholdEnv(raw: string): number[] {
  const text = raw.trim().toLowerCase();
  if (text === "" || text === "off" || text === "none" || text === "disabled") return [];
  return text
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map(Number);
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = process.env;
  let file: Partial<Config> = {};
  const p = path.join(ROOT, "config.json");
  if (fs.existsSync(p)) {
    try {
      file = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<Config>;
    } catch (err) {
      throw new Error(`config.json 解析失败：${(err as Error).message}`);
    }
  }

  const merged: Config = {
    baseUrl: "https://api.deepseek.com/anthropic",
    apiKey: "",
    model: "deepseek-flash",
    maxTokens: 8192,
    temperature: 0.3,
    maxStepsPerTurn: 0,
    maxParallelToolCalls: 10,
    compactThreshold: 0.8,
    compactKeepLast: 6,
    toolResultPruneThreshold: 8192,
    pruneHeadChars: 4096,
    pruneTailChars: 1024,
    repeatThresholds: [3, 5, 8],
    repeatPreviewChars: 500,
    llmMaxRetries: 5,
    llmRetryBaseDelayMs: 500,
    llmRetryMaxDelayMs: 10_000,
    llmIdleTimeoutMs: 120_000,
    breakerThreshold: 3,
    breakerCooldownMs: 30_000,
    subagentReview: true,
    subagentReportChars: 12_000,
    runtimeContext: true,
    askUser: true,
    askUserWaitMs: 120000,
    webSearch: true,
    webFetch: true,
    webFetchMaxChars: 30000,
    webSearchMaxUses: 3,
    instructions: true,
    instructionsMaxChars: 8000,
    skills: true,
    mcp: true,
    shellPersistent: true,
    shellProfile: "none",
    shellJobs: true,
    lsp: true,
    todo: true,
    todoAllowParallelInProgress: false,
    goal: true,
    goalDefaultMaxRounds: 256,
    goalBlockedAfterRounds: 3,
    goalMaxRoundsPerRun: 8,
    planMode: true,
    planModeStrict: true,
    memory: true,
    memoryDir: "",
    memoryL3MaxChars: 1200,
    memoryDistillOnCompact: false,
    sandboxMode: "read-only",
    additionalWritableRoots: [],
    sandboxShell: true,
    browserUse: {
      enabled: false,
      provider: "playwright",
      mode: "launch",
      headless: true,
    },
    attachments: true,
    attachmentMaxBytes: 3_932_160,
    attachmentMaxDimension: 2000,
    attachmentMaxImagesPerMessage: 20,
    lspServers: {},
    mcpServers: {},
    workflowMaxConcurrent: 4,
    workflowMaxAgents: 50,
    workflowTokensPerAgent: 3500,
    workflowTimeoutMs: 600_000,
    contextBudget: 1_000_000,
    policy: "ask",
    cwd: process.cwd(),
    ...file,
    ...(env.HARNESS_BASE_URL ? { baseUrl: env.HARNESS_BASE_URL } : {}),
    ...(env.HARNESS_API_KEY ? { apiKey: env.HARNESS_API_KEY } : {}),
    ...(env.HARNESS_MODEL ? { model: env.HARNESS_MODEL } : {}),
    ...(env.HARNESS_MAX_PARALLEL ? { maxParallelToolCalls: Number(env.HARNESS_MAX_PARALLEL) } : {}),
    ...(env.HARNESS_POLICY ? { policy: env.HARNESS_POLICY } : {}),
    ...(env.HARNESS_CWD ? { cwd: env.HARNESS_CWD } : {}),
    ...(env.HARNESS_CONTEXT_BUDGET ? { contextBudget: Number(env.HARNESS_CONTEXT_BUDGET) } : {}),
    ...(env.HARNESS_COMPACT_THRESHOLD ? { compactThreshold: Number(env.HARNESS_COMPACT_THRESHOLD) } : {}),
    ...(env.HARNESS_PRUNE_THRESHOLD ? { toolResultPruneThreshold: Number(env.HARNESS_PRUNE_THRESHOLD) } : {}),
    ...(env.HARNESS_PRUNE_HEAD ? { pruneHeadChars: Number(env.HARNESS_PRUNE_HEAD) } : {}),
    ...(env.HARNESS_PRUNE_TAIL ? { pruneTailChars: Number(env.HARNESS_PRUNE_TAIL) } : {}),
    // 逗号分隔的阈值；`off`/`none`/`disabled` 或空串表示**关闭**（跑"有/没有它"的对照实验用）。
    // 为什么要关键字：Windows 上把环境变量设成空串等于删掉它，光靠空串分不出"关闭"和"没设"。
    ...(env.HARNESS_REPEAT_THRESHOLDS !== undefined
      ? {
          repeatThresholds: parseThresholdEnv(env.HARNESS_REPEAT_THRESHOLDS),
        }
      : {}),
    ...(env.HARNESS_LLM_MAX_RETRIES ? { llmMaxRetries: Number(env.HARNESS_LLM_MAX_RETRIES) } : {}),
    ...(env.HARNESS_LLM_RETRY_BASE_MS ? { llmRetryBaseDelayMs: Number(env.HARNESS_LLM_RETRY_BASE_MS) } : {}),
    ...(env.HARNESS_LLM_RETRY_MAX_MS ? { llmRetryMaxDelayMs: Number(env.HARNESS_LLM_RETRY_MAX_MS) } : {}),
    ...(env.HARNESS_LLM_IDLE_TIMEOUT_MS !== undefined
      ? { llmIdleTimeoutMs: Number(env.HARNESS_LLM_IDLE_TIMEOUT_MS) }
      : {}),
    ...(env.HARNESS_BREAKER_THRESHOLD ? { breakerThreshold: Number(env.HARNESS_BREAKER_THRESHOLD) } : {}),
    ...(env.HARNESS_BREAKER_COOLDOWN_MS ? { breakerCooldownMs: Number(env.HARNESS_BREAKER_COOLDOWN_MS) } : {}),
    ...(env.HARNESS_SUBAGENT_REVIEW !== undefined
      ? { subagentReview: !/^(0|false|off|no)$/i.test(env.HARNESS_SUBAGENT_REVIEW.trim()) }
      : {}),
    ...(env.HARNESS_SUBAGENT_REPORT_CHARS ? { subagentReportChars: Number(env.HARNESS_SUBAGENT_REPORT_CHARS) } : {}),
    // 关掉运行时上下文（跑"模型知不知道现在几点"的对照实验）
    ...(env.HARNESS_RUNTIME_CONTEXT !== undefined
      ? { runtimeContext: !/^(0|false|off|no)$/i.test(env.HARNESS_RUNTIME_CONTEXT.trim()) }
      : {}),
    // 关掉 ask_user（自动化/无人值守时不想让模型停下来等人）
    ...(env.HARNESS_ASK_USER !== undefined
      ? { askUser: !/^(0|false|off|no)$/i.test(env.HARNESS_ASK_USER.trim()) }
      : {}),
    ...(env.HARNESS_ASK_USER_WAIT_MS ? { askUserWaitMs: Number(env.HARNESS_ASK_USER_WAIT_MS) } : {}),
    ...(env.HARNESS_WEB_SEARCH !== undefined
      ? { webSearch: !/^(0|false|off|no)$/i.test(env.HARNESS_WEB_SEARCH.trim()) }
      : {}),
    ...(env.HARNESS_WEB_FETCH !== undefined
      ? { webFetch: !/^(0|false|off|no)$/i.test(env.HARNESS_WEB_FETCH.trim()) }
      : {}),
    ...(env.HARNESS_WEB_FETCH_MAX_CHARS ? { webFetchMaxChars: Number(env.HARNESS_WEB_FETCH_MAX_CHARS) } : {}),
    ...(env.HARNESS_WEB_SEARCH_MAX_USES ? { webSearchMaxUses: Number(env.HARNESS_WEB_SEARCH_MAX_USES) } : {}),
    ...(env.HARNESS_SANDBOX !== undefined
      ? { sandboxMode: env.HARNESS_SANDBOX.trim() as "read-only" | "workspace-write" | "danger-full-access" }
      : {}),
    ...(env.HARNESS_SANDBOX_SHELL !== undefined
      ? { sandboxShell: !/^(0|false|off|no)$/i.test(env.HARNESS_SANDBOX_SHELL.trim()) }
      : {}),
    ...(env.HARNESS_PLAN_MODE !== undefined
      ? { planMode: !/^(0|false|off|no)$/i.test(env.HARNESS_PLAN_MODE.trim()) }
      : {}),
    ...(env.HARNESS_PLAN_STRICT !== undefined
      ? { planModeStrict: !/^(0|false|off|no)$/i.test(env.HARNESS_PLAN_STRICT.trim()) }
      : {}),
    ...(env.HARNESS_MEMORY !== undefined
      ? { memory: !/^(0|false|off|no)$/i.test(env.HARNESS_MEMORY.trim()) }
      : {}),
    ...(env.HARNESS_MEMORY_DIR ? { memoryDir: env.HARNESS_MEMORY_DIR.trim() } : {}),
    ...(env.HARNESS_MEMORY_L3_MAX_CHARS ? { memoryL3MaxChars: Number(env.HARNESS_MEMORY_L3_MAX_CHARS) } : {}),
    ...(env.HARNESS_MEMORY_DISTILL_ON_COMPACT !== undefined
      ? { memoryDistillOnCompact: !/^(0|false|off|no)$/i.test(env.HARNESS_MEMORY_DISTILL_ON_COMPACT.trim()) }
      : {}),
    ...(env.HARNESS_GOAL !== undefined
      ? { goal: !/^(0|false|off|no)$/i.test(env.HARNESS_GOAL.trim()) }
      : {}),
    ...(env.HARNESS_TODO !== undefined
      ? { todo: !/^(0|false|off|no)$/i.test(env.HARNESS_TODO.trim()) }
      : {}),
    ...(env.HARNESS_TODO_PARALLEL !== undefined
      ? { todoAllowParallelInProgress: !/^(0|false|off|no)$/i.test(env.HARNESS_TODO_PARALLEL.trim()) }
      : {}),
    ...(env.HARNESS_BROWSER !== undefined
      ? {
          browserUse: {
            provider: "playwright", mode: "launch", headless: true,
            enabled: !/^(0|false|off|no)$/i.test(env.HARNESS_BROWSER.trim()),
          },
        }
      : {}),
    ...(env.HARNESS_ATTACHMENTS !== undefined
      ? { attachments: !/^(0|false|off|no)$/i.test(env.HARNESS_ATTACHMENTS.trim()) }
      : {}),
    ...(env.HARNESS_ATTACHMENT_MAX_BYTES ? { attachmentMaxBytes: Number(env.HARNESS_ATTACHMENT_MAX_BYTES) } : {}),
    ...(env.HARNESS_ATTACHMENT_MAX_DIMENSION
      ? { attachmentMaxDimension: Number(env.HARNESS_ATTACHMENT_MAX_DIMENSION) }
      : {}),
    ...(env.HARNESS_LSP !== undefined
      ? { lsp: !/^(0|false|off|no)$/i.test(env.HARNESS_LSP.trim()) }
      : {}),
    ...(env.HARNESS_SHELL_PROFILE
      ? { shellProfile: /^(user|profile|1|true|yes|on)$/i.test(env.HARNESS_SHELL_PROFILE.trim()) ? "user" : "none" }
      : {}),
    ...(env.HARNESS_SHELL_JOBS !== undefined
      ? { shellJobs: !/^(0|false|off|no)$/i.test(env.HARNESS_SHELL_JOBS.trim()) }
      : {}),
    ...(env.HARNESS_SHELL_PERSISTENT !== undefined
      ? { shellPersistent: !/^(0|false|off|no)$/i.test(env.HARNESS_SHELL_PERSISTENT.trim()) }
      : {}),
    ...(env.HARNESS_MCP !== undefined
      ? { mcp: !/^(0|false|off|no)$/i.test(env.HARNESS_MCP.trim()) }
      : {}),
    ...(env.HARNESS_INSTRUCTIONS !== undefined
      ? { instructions: !/^(0|false|off|no)$/i.test(env.HARNESS_INSTRUCTIONS.trim()) }
      : {}),
    ...(env.HARNESS_SKILLS !== undefined
      ? { skills: !/^(0|false|off|no)$/i.test(env.HARNESS_SKILLS.trim()) }
      : {}),
    ...(env.HARNESS_INSTRUCTIONS_MAX_CHARS ? { instructionsMaxChars: Number(env.HARNESS_INSTRUCTIONS_MAX_CHARS) } : {}),
    ...overrides,
  };

  if (!merged.apiKey) {
    throw new Error("缺少 apiKey：请在 config.json 里填写，或设置 HARNESS_API_KEY");
  }
  // 配置期就校验：阈值配错了要在启动时炸，不能表现成"保护好像没生效"
  merged.repeatThresholds = normalizeThresholds(merged.repeatThresholds);
  if (!Number.isInteger(merged.repeatPreviewChars) || merged.repeatPreviewChars < 1) {
    throw new Error(`repeatPreviewChars 必须是 >=1 的整数，收到 ${String(merged.repeatPreviewChars)}`);
  }
  if (!Number.isInteger(merged.llmIdleTimeoutMs) || merged.llmIdleTimeoutMs < 0) {
    throw new Error(
      `llmIdleTimeoutMs 必须是 >=0 的整数（0 = 关闭空闲超时），收到 ${String(merged.llmIdleTimeoutMs)}`,
    );
  }
  if (!Number.isInteger(merged.breakerThreshold) || merged.breakerThreshold < 0) {
    throw new Error(`breakerThreshold 必须是 >=0 的整数（0 = 关闭熔断），收到 ${String(merged.breakerThreshold)}`);
  }
  if (!Number.isInteger(merged.breakerCooldownMs) || merged.breakerCooldownMs < 0) {
    throw new Error(`breakerCooldownMs 必须是 >=0 的整数，收到 ${String(merged.breakerCooldownMs)}`);
  }
  if (!Number.isInteger(merged.subagentReportChars) || merged.subagentReportChars < 0) {
    throw new Error(`subagentReportChars 必须是 >=0 的整数（0 = 不限），收到 ${String(merged.subagentReportChars)}`);
  }
  if (!Number.isInteger(merged.memoryL3MaxChars) || merged.memoryL3MaxChars < 100) {
    throw new Error(`memoryL3MaxChars 必须是 >=100 的整数，收到 ${String(merged.memoryL3MaxChars)}`);
  }
  merged.cwd = path.resolve(merged.cwd);
  return merged;
}
