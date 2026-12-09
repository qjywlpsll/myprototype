/**
 * 核心 loop —— 对照 DSH packages/core/agent-loop/src/agent.ts。
 *
 * 循环不持有历史：历史每步从 session.deriveMessages() 算出来。
 *
 * 骨架三个函数：
 *   run()     投递输入
 *   turnOnce() 开轮次，逐步推进，判断"还欠不欠工作"
 *   stepOnce() 一次模型请求 + 它引发的工具批次
 *
 * 里面依然没有任何意图识别 / 任务分类器 / 复杂度路由。
 * 唯一的决策点是模型吐出的 tool-call；运行时只做四件事：
 * 组装上下文、过策略检查点、派发工具、判断还欠不欠一次请求。
 */

import { compact, estimateMessages, COMPACTION_INSTRUCTION, asPlainTextMessages } from "./compaction.ts";
import { pruneToolResults } from "./prune.ts";
import { TokenMeter } from "./token-meter.ts";
import { newId } from "./id.ts";
import { shouldHintAnchor, ANCHOR_HINT_TEXT } from "./anchors.ts";
import { RepeatGuard } from "./repeat-guard.ts";
import { buildRuntimeContext, defaultTimeZone } from "./runtime-context.ts";
import { readTodos } from "./todo.ts";
import { readGoal } from "./goal.ts";
import { readPlanMode } from "./plan-mode.ts";
import {
  WIDER_MODES,
  projectSandbox,
  escalationHintMarker,
  sandboxModeForPolicy,
  sandboxDenialMarker,
  validateEscalationArgs,
} from "./sandbox.ts";
import { preambleMessage, type PreambleResult } from "./preamble.ts";
import type { ImageMeta, RuntimeContextResult } from "./runtime-context.ts";
import { normalizeRetryPolicy, withRetry } from "./retry.ts";
import { Breaker } from "./breaker.ts";
import { overrideSystemPrompt } from "./system-prompt.ts";
import type { AssembledPrompt, SystemPromptRegistry } from "./system-prompt.ts";
import type { RetryGiveUpInfo, RetryPolicy, RetryScheduledInfo } from "./retry.ts";
import type { Session } from "./session.ts";
import type {
  AgentKind,
  ApprovalChannel,
  Block,
  Emit,
  Llm,
  LlmRequest,
  LlmResponse,
  Message,
  Policy,
  PolicyDecision,
  StepEndReason,
  ToolHost,
  ToolRunner,
  TurnEndReason,
  Usage,
} from "../domain/index.ts";

export interface AgentOptions {
  id: string;
  model: string;
  maxTokens: number;
  temperature: number;
  session: Session;
  llm: Llm;
  /** 宽接口：循环只依赖 ToolHost，不认识具体注册表，更不认识任何具体工具。 */
  registry: ToolHost;
  runner: ToolRunner;
  policy: Policy;
  approvals: ApprovalChannel;
  emit: Emit;
  maxStepsPerTurn?: number;
  contextBudget?: number;
  compactThreshold?: number;
  compactKeepLast?: number;
  /** 工具结果超过多少个 Unicode 码点就剪枝；0 表示关闭。默认 8192。 */
  pruneThreshold?: number;
  /** 剪枝保留的头部码点数，默认 4096（4:1 偏头） */
  pruneHeadChars?: number;
  /** 剪枝保留的尾部码点数，默认 1024 */
  pruneTailChars?: number;
  /**
   * 重复调用保护：连续相同调用的提醒阈值（升序、>=2），默认 `[3,5,8]`。
   * 传 `[]` 表示显式关闭（为了能跑"有/没有它"的对照实验）。
   */
  repeatThresholds?: readonly number[];
  /** 重复提醒里参数预览的最大字符数，默认 500。 */
  repeatPreviewChars?: number;
  /** LLM 请求重试策略（缺省 4 次尝试 / 500ms 起 / 指数 + 抖动）。 */
  retryPolicy?: Partial<RetryPolicy>;
  /**
   * 熔断器（课件第 4 层）。缺省 = 关闭。
   *
   * 只该由装配层传：它是**进程级**判断（"这个 provider 现在值不值得打"），
   * 而 Agent 可能是子代理 —— 子代理各带一个熔断器就等于没有熔断。
   */
  breaker?: Breaker;
  /** 计划模式下是否**硬性只读**（默认 true；false = 还原 DSH 的"软引导"） */
  planModeStrict?: boolean;
  /** 沙箱配置（默认 read-only；对齐 DSH） */
  sandbox?: import("./sandbox.ts").SandboxConfig;
  /**
   * 是否把运行时上下文（时间 / 工作目录 / 策略）注入请求末尾。默认 true。
   * 关掉是为了跑对照实验（"模型知道现在是几点"到底有没有用）。
   */
  runtimeContext?: boolean;
  /** 策略名（readonly / ask / allow / trust）—— 让模型知道什么会被拒，而不是自己试出来。 */
  policyName?: string;
  /** IANA 时区，默认跟随进程。 */
  timeZone?: string;
  /** 时钟：测试里注入固定时间，保证断言稳定。 */
  clock?: () => Date;
  /**
   * 系统提示词段位注册表。
   *
   * 不传 = 沿用会话里已有的 system 消息（兼容旧行为/直接构造的场景）。
   * 传了 = 每步装配一次，内容变化时追加一条 `system/message`。
   */
  systemPrompt?: SystemPromptRegistry;
  /** 部署级覆盖：整段替换装配结果（例如工作目录下的 SYSTEM.md）。 */
  systemPromptOverride?: string;
  /**
   * 持久指令前言（规则 / 技能目录 / 按需 MCP 目录）。
   *
   * 每请求现算、拼在消息**最前面**；不占 surface、不累积；内容变了才落一条
   * `context/preamble` 审计事件。见 `core/preamble.ts` 头注释（为什么从系统提示词挪出来）。
   */
  preamble?: () => PreambleResult;
  /**
   * 压缩完成后，把**被遮蔽的原文**交给它（记忆蒸馏挂在这里）。
   *
   * 为什么是回调而不是直接 import 蒸馏器：core 的循环不该知道"记忆"长什么样。
   * 装配层决定要不要蒸馏、蒸到哪个目录、用什么模型。
   *
   * 约定：**必须是同步、快速、不抛异常**的。循环在压缩刚结束时调用它，
   * 真正的 LLM 蒸馏由装配层自己 fire-and-forget，不能拖慢这一轮。
   */
  onCompacted?: (info: {
    session: Session;
    shadowedSeqs: number[];
    regions: number;
  }) => void;
  /** 父级 agent id（子代理/员工身份段位用）。 */
  parentId?: string;
  /**
   * 主 agent 是否按"调度者"定位（只调度、不自己做开发/测试）。
   * 只影响系统提示词，不删工具；缺省 false。
   */
  leadCoordinator?: boolean;
  /** 委派深度，根为 0。 */
  depth?: number;
  /**
   * 身份类别（lead / member / subagent）。缺省按 depth 推断：0=lead，>0=subagent。
   * 长期员工必须显式传 `member`，否则会被渲染成一次性子代理的身份。
   */
  kind?: AgentKind;
  /** 员工显示名（中文名可以直接放这里；内部路径/记忆用 slug）。 */
  displayName?: string;
  /** 员工角色显示名（如"研究员"/"开发"）。 */
  roleLabel?: string;
  /** 中止信号：取消时循环在下一个边界停下，不再发起新的模型请求或工具调用。 */
  signal?: AbortSignal;
}

/** 一轮的累计统计，CLI 结束时展示。 */
export interface TurnStats {
  turns: number;
  steps: number;
  toolCalls: number;
  compactions: number;
  /** 模型请求因为可重试错误被重发的次数（不是"步数"——一步里可能重试多次）。 */
  llmRetries: number;
  usage: Usage;
}

export class Agent {
  readonly id: string;
  /** 委派深度：根是 0，它派出来的子代理是 1；长期员工固定为 1。 */
  readonly depth: number;
  /** 身份类别（lead / member / subagent）：身份段与分工纪律按它分支，不再只看 depth。 */
  readonly kind: AgentKind;
  /** 员工显示名（中文名在这里；路径/记忆/工具前缀用 id 对应的 slug）。 */
  readonly displayName?: string;
  /** 员工角色显示名（如"研究员"）。 */
  readonly roleLabel?: string;
  readonly session: Session;
  stats: TurnStats = {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    compactions: 0,
    llmRetries: 0,
    usage: { input: 0, output: 0 },
  };

  private readonly llm: Llm;
  private readonly registry: ToolHost;
  private readonly runner: ToolRunner;
  private policy: Policy;
  private readonly approvals: ApprovalChannel;
  private readonly emit: Emit;
  private readonly maxStepsPerTurn: number;
  private readonly contextBudget: number;
  private readonly compactThreshold: number;
  private readonly compactKeepLast: number;
  private readonly pruneThreshold: number;
  private readonly pruneHeadChars: number;
  private readonly pruneTailChars: number;
  /** token 计量：估算器负责预测，真实 usage 负责校准 */
  private readonly meter: TokenMeter;
  /** 重复调用保护：每个 agent 一条链，子代理各管各的 */
  private readonly repeat: RepeatGuard;
  /** LLM 请求重试策略（配置期校验过） */
  private readonly retryPolicy: RetryPolicy;
  /** 熔断器：连续失败到阈值就不再打上游（缺省关闭） */
  private readonly breaker: Breaker;
  private readonly planModeStrict: boolean;
  private readonly sandboxConfig: import("./sandbox.ts").SandboxConfig;
  /** 运行时上下文开关与参数 */
  private readonly runtimeContextEnabled: boolean;
  private policyName: string;
  private readonly timeZone: string;
  private readonly clock: () => Date;
  /** 上一次注入的文本（内容不变就不重复落盘） */
  private lastRuntimeContextText?: string;
  private runtimeContextLogCount = 0;
  private lastPreambleHash = "";
  private preambleLogCount = 0;
  /** 前言来源（装配层注入；子代理也会带同一份） */
  private readonly preambleSource?: () => PreambleResult;
  /** 上一次发起模型请求的时刻（用于运行时上下文里的"距上一次请求"） */
  private lastRequestAt?: number;
  /** 系统提示词段位（不传则沿用会话里已有的 system 消息） */
  private readonly systemPromptRegistry?: SystemPromptRegistry;
  private readonly systemPromptOverride?: string;
  private readonly parentId?: string;
  /** 主 agent 的调度者定位（只影响提示词） */
  private readonly leadCoordinator: boolean;
  /** 压缩完成后的回调（记忆蒸馏挂这里；装配层负责真正的异步工作） */
  private readonly onCompacted?: (info: { session: Session; shadowedSeqs: number[]; regions: number }) => void;
  /** 上一次准入的系统提示词文本（内容不变就不重复落盘） */
  private lastSystemPromptText?: string;
  private systemPromptAdmissions = 0;
  private readonly reqCfg: { model: string; maxTokens: number; temperature: number };
  private signal?: AbortSignal;
  /** 待准入的输入。source 用于标记来源（如 subagent-settled）。 */
  private readonly pending: { text: string; source?: string; images?: ImageMeta[] }[] = [];

  private turn = 0;
  private step = 0;
  /** 上一次成功压缩时的日志长度，用于防止"压不下去就每步都压"的抖动 */
  private lastCompactionLogLength = -1;
  /**
   * 自上次成功压缩以来经过的轮数（滚动压缩的计时器）。
   * 默认没有任何人读它；只有 `HARNESS_COMPACT_ROLLING_TURNS > 0` 时才影响触发。
   */
  private turnsSinceCompaction = 0;
  /** 上一次**尝试**滚动压缩的轮次：同一轮只试一次，避免每步都到期把上下文反复剁碎。 */
  private lastRollingCompactTurn = -1;
  /** 当前是否有一轮正在跑（用于 deliver 判断"排队"还是"直接开新一轮"）。 */
  private running = false;
  /** 本轮开始时的日志长度 = fork 的截点（不含进行中的这一轮）。 */
  private turnStartSeq = 0;

  constructor(opts: AgentOptions) {
    this.id = opts.id;
    this.depth = opts.depth ?? 0;
    this.kind = opts.kind ?? ((opts.depth ?? 0) > 0 ? "subagent" : "lead");
    this.displayName = opts.displayName;
    this.roleLabel = opts.roleLabel;
    this.session = opts.session;
    this.llm = opts.llm;
    this.registry = opts.registry;
    this.runner = opts.runner;
    this.policy = opts.policy;
    this.approvals = opts.approvals;
    this.emit = opts.emit;
    this.maxStepsPerTurn = opts.maxStepsPerTurn ?? 0;
    this.contextBudget = opts.contextBudget ?? 1_000_000;
    this.compactThreshold = opts.compactThreshold ?? 0.8;
    this.compactKeepLast = opts.compactKeepLast ?? 6;
    this.pruneThreshold = opts.pruneThreshold ?? 8192;
    this.pruneHeadChars = opts.pruneHeadChars ?? 4096;
    this.pruneTailChars = opts.pruneTailChars ?? 1024;
    this.meter = new TokenMeter(this.contextBudget);
    this.repeat = new RepeatGuard({
      ...(opts.repeatThresholds ? { thresholds: opts.repeatThresholds } : {}),
      ...(opts.repeatPreviewChars !== undefined ? { previewChars: opts.repeatPreviewChars } : {}),
    });
    this.retryPolicy = normalizeRetryPolicy(opts.retryPolicy);
    // 缺省关闭：测试/子代理不该凭空多出一个"第二次就拒绝"的行为
    this.breaker = opts.breaker ?? new Breaker({ name: "llm", failureThreshold: 0, cooldownMs: 0 });
    this.planModeStrict = opts.planModeStrict ?? true;
    // 库层面的默认是"不限制"（等价 danger-full-access）；部署层（config）默认 read-only。
    // 这样测试/嵌入式调用不会因为沙箱默认值突然全被拒，而真正的入口显式传沙箱配置。
    this.sandboxConfig = opts.sandbox ?? {
      mode: "danger-full-access",
      workspaceRoot: process.cwd(),
      shellSandbox: false,
    };
    this.runtimeContextEnabled = opts.runtimeContext !== false;
    this.preambleSource = opts.preamble;
    this.policyName = opts.policyName ?? "unknown";
    this.timeZone = opts.timeZone ?? defaultTimeZone();
    this.clock = opts.clock ?? (() => new Date());
    this.systemPromptRegistry = opts.systemPrompt;
    this.systemPromptOverride = opts.systemPromptOverride;
    this.parentId = opts.parentId;
    this.leadCoordinator = opts.leadCoordinator === true;
    this.onCompacted = opts.onCompacted;
    this.reqCfg = { model: opts.model, maxTokens: opts.maxTokens, temperature: opts.temperature };
    this.signal = opts.signal;
  }

  // ───────────────────────── 对外入口 ─────────────────────────

  async run(input: string, options: { images?: ImageMeta[]; source?: string } = {}): Promise<TurnEndReason> {
    // 真实用户输入 = 新的意图，跨过它的重复不再算"原地踏圈"
    // （子代理通知走 deliver()，不重置 —— 那只是外部事件，不是用户换了议题）
    this.repeat.reset();
    this.pending.push({
      text: input,
      ...(options.images && options.images.length > 0 ? { images: options.images } : {}),
      source: options.source ?? "user", // 显式记录来源：人类输入也留痕，goal 续行据此计数
    });
    return this.drive();
  }

  /**
   * 投递一条消息（子代理完成通知、steering 等）。
   *
   * 两个分支就是"等待不是阻塞"的实现：
   *  - 我正在跑 → 只入队，下一步会被 preStep 领取（等价 steering）
   *  - 我空闲   → 直接开新一轮，并把这个 promise 解析成那一轮的结局
   */
  async deliver(text: string, source?: string): Promise<TurnEndReason | undefined> {
    this.pending.push({ text, ...(source ? { source } : {}) });
    if (this.running) return undefined;
    return this.drive();
  }

  /**
   * 预置一条待准入消息（**不触发新一轮**）。
   *
   * 用途：宿主在启动一轮之前，把离线期间积压的异步通知塞进队列，由紧接着的
   * `run()` 在第一个 preStep 一起领取。
   *
   * 为什么不能用 `deliver()`：agent 空闲时 deliver 会**就地开一轮**；如果宿主随后
   * 又调 `run()`，两个 drive 会并发写同一条会话 —— 2026-12-03 22:07 的真实事故就是
   * 旧 agent 被残留的后台任务通知唤醒，把 user 消息插进了当前运行的
   * tool_use 与 tool_result 之间（真实 API 直接 400）。
   */
  preloadDelivery(text: string, source?: string): void {
    this.pending.push({ text, ...(source ? { source } : {}) });
  }

  /**
   * 运行时切换策略（REPL `/policy` 用）。
   *
   * 名字必须和 Policy 函数一起换：`trust` 档的沙箱放开是按**当前策略名**判断的
   * （见 `effectiveSandboxMode`），只换函数会出现"审批放行、沙箱仍拦"的半截状态。
   */
  setPolicy(policy: Policy, name: string): void {
    this.policy = policy;
    this.policyName = name;
  }

  /** 本次调用的生效沙箱模式（策略覆盖 > 会话日志覆盖 > 部署默认）。 */
  private effectiveSandboxMode(): import("./sandbox.ts").SandboxMode {
    return sandboxModeForPolicy(this.policyName, this.session.log, this.sandboxConfig.mode);
  }

  /**
   * 当前**生效**的沙箱配置（只读）。
   *
   * 用途有两个，都是"授予"的判据：
   *   1. **委派**：子代理能做什么由启动它的 agent 决定，而"能授予多少"不能超过自己
   *      （`read-only` 的父级授予不了 `workspace-write`，见 `narrowerMode`）；
   *   2. **装配**：员工与主 agent 同权限，宿主据此给员工同一份配置。
   */
  get effectiveSandbox(): import("./sandbox.ts").SandboxConfig {
    return { ...this.sandboxConfig, mode: this.effectiveSandboxMode() };
  }

  /** 构造给工具用的沙箱上下文（含升权审批；只对本次调用生效）。 */
  private sandboxContext(): NonNullable<ToolContext["sandbox"]> {
    const mode = this.effectiveSandboxMode();
    return {
      mode,
      workspaceRoot: this.sandboxConfig.workspaceRoot,
      additionalWritableRoots: this.sandboxConfig.additionalWritableRoots ?? [],
      shellSandbox: this.sandboxConfig.shellSandbox,
      requestEscalation: async (target, justification) => {
        try {
          validateEscalationArgs(target, justification);
        } catch {
          return false;
        }
        if (!WIDER_MODES[mode].includes(target)) return false;
        const request = {
          id: `sbx_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
          name: "sandbox_escalation",
          risk: "exec" as const,
          input: { from: mode, to: target },
          reason: `请求沙箱升权：${mode} → ${target}。理由：${justification}`,
        };
        this.emit("approval/required", { ...request, name: "sandbox_escalation" });
        const decision = await this.approvals.ask(request);
        this.emit("approval/resolved", {
          id: request.id,
          name: "sandbox_escalation",
          approved: decision.approved,
          by: this.approvals.name,
        });
        this.session.append("sandbox/escalation", {
          from: mode,
          to: target,
          justification,
          approved: decision.approved,
          ...(decision.reason ? { reason: decision.reason } : {}),
        });
        return decision.approved;
      },
    };
  }

  /** 设置/清除中止信号（每次运行前由 CLI 注入新的 controller）。 */
  setSignal(signal?: AbortSignal): void {
    this.signal = signal;
  }

  /**
   * 本次运行的中止信号（只读）。
   *
   * 子代理要用它做**取消贯通**：父级按停时，子代理必须跟着停，
   * 否则"取消"就只是表面取消（笔记 03/04 的老问题）。
   */
  get abortSignal(): AbortSignal | undefined {
    return this.signal;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** 计量报告，给 CLI / 观测用。 */
  get meterReport(): ReturnType<TokenMeter["report"]> {
    return this.meter.report();
  }

  /** 上下文构成（诊断用）：system / tools / messages 各占多少。 */
  get contextBreakdown(): ReturnType<TokenMeter["breakdown"]> {
    return this.meter.breakdown(this.session.deriveMessages(), this.registry.list());
  }

  /** 估算函数（暴露给外部做对照，比如测试里比较校准前后）。 */
  estimateTokens(messages: Message[]): number {
    return this.meter.estimate(messages);
  }

  /** fork 的截点：父级已完成的日志前缀（不含进行中的这一轮）。 */
  get forkPoint(): number {
    return this.turnStartSeq;
  }

  /** 最后一条非空 assistant 文本，给子代理结算结果用。 */
  lastAssistantText(): string {
    for (let i = this.session.log.length - 1; i >= 0; i--) {
      const e = this.session.log[i];
      if (e.type !== "assistant/message") continue;
      const msg = e.data.message as Message | undefined;
      const text = (msg?.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("")
        .trim();
      if (text) return text;
    }
    return "";
  }

  private async drive(): Promise<TurnEndReason> {
    this.running = true;
    let reason: TurnEndReason = { kind: "completed" };
    try {
      let more = true;
      while (more) {
        if (this.signal?.aborted) {
          reason = { kind: "aborted", reason: abortReason(this.signal) };
          break;
        }
        reason = await this.turnOnce();
        more = this.pending.length > 0;
      }
    } finally {
      this.running = false;
      // ── 收尾：取消时不让"已经投进来、还没轮到"的消息凭空消失 ──
      //
      // 用户在你运行期间补充的话，如果恰好在你按停时还排在 pending 里，
      // 它只存在于内存 —— 进程一退就丢了。这违反"发言必留痕"。
      // 所以这里把它**落盘**：下一轮/下次 --resume 时历史里能看到用户当时说了什么。
      if (this.pending.length > 0) {
        const claimed = this.preStep().messages;
        if (claimed.length > 0) {
          try {
            this.admitInputs(claimed);
          } catch (err) {
            this.emit("notice", {
              level: "warn",
              message: `收尾时落盘待处理输入失败：${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
      }
    }
    return reason;
  }

  // ───────────────────────── 轮次 ─────────────────────────

  private async turnOnce(): Promise<TurnEndReason> {
    const turn = ++this.turn;
    this.stats.turns++;
    // 滚动压缩的计时：距离上次成功压缩过了几轮（没开滚动压缩时只是个没人读的计数器）
    this.turnsSinceCompaction++;
    // fork 截点：本轮之前的日志长度。子代理只继承到这里。
    this.turnStartSeq = this.session.logLength;
    // 轮次边界是**事实**，落一条非 surface 事件：
    // todo 投影用它判断"上一轮的计划已经过期"（对齐 DSH 的 turn/start 清空语义），
    // 也方便以后 goal/plan 复用同一个边界。
    this.session.append("turn/start", { turn });
    this.emit("turn/start", { turn });

    let turnEnds: TurnEndReason | null = null;
    let stepsThisTurn = 0;

    try {
      while (true) {
        // 取消边界：在**步**与**步**之间检查，不在模型请求中间硬切
        if (this.signal?.aborted) {
          turnEnds = { kind: "aborted", reason: abortReason(this.signal) };
          break;
        }
        const step = this.step + 1;

        const decision = this.preStep();
        if (step === 1 && decision.messages.length === 0) {
          turnEnds = { kind: "completed" };
          break;
        }

        this.emit("step/start", { turn, step });
        this.step = step;
        this.stats.steps++;
        stepsThisTurn++;

        const stepEnd = await this.stepOnce(decision.messages);
        if (turnEnds === null || turnEnds.kind !== "max-tokens") turnEnds = stepEnd;
        this.emit("step/end", { turn, step });

        // 还欠工作吗？stepEnd === null 表示刚跑过工具、还欠一次请求。
        if (stepEnd !== null && this.pending.length === 0) break;

        if (this.maxStepsPerTurn > 0 && stepsThisTurn >= this.maxStepsPerTurn) {
          this.emit("notice", { level: "warn", message: `达到 maxStepsPerTurn=${this.maxStepsPerTurn}，强制收轮` });
          break;
        }
      }
    } catch (err) {
      if (this.signal?.aborted) {
        turnEnds = { kind: "aborted", reason: abortReason(this.signal) };
      } else {
        turnEnds = { kind: "error", message: err instanceof Error ? err.message : String(err) };
        this.emit("notice", { level: "error", message: turnEnds.message });
      }
    }

    this.emit("turn/end", { turn, reason: turnEnds ?? { kind: "completed" } });
    return turnEnds ?? { kind: "completed" };
  }

  private preStep(): { messages: { text: string; source?: string }[] } {
    const claimed = this.pending.splice(0, this.pending.length);
    this.emit("agent/pre-step", { claimed: claimed.length, tools: this.registry.names() });
    return { messages: claimed };
  }

  // ───────────────────────── 步骤 ─────────────────────────

  /**
   * 准入本步领到的输入。
   *
   * **只在第一次尝试调用** —— 重试不能再把手里的消息写一遍，否则同一条用户消息会在历史里出现两次。
   * 这就是官方 `step()` 里 `if (firstAttempt)` 那个守卫的等价物。
   */
  private admitInputs(claimed: { text: string; source?: string }[]): void {
    let steeringNoteAdded = false;
    for (const m of claimed) {
      // 用户在你运行期间追加的内容：先给一句**系统旁白**，再**原样**落用户消息。
      //
      // 这是"事实可派生，发言必留痕"的落点：
      //   - 旁白是系统的字（说明"这是在任务中途补充的，别从头重来"）；
      //   - 用户原文一个字都不改、不合并、不去重，作为一等 user/message 事件进日志。
      // 绝不能把它并进 `runtime/context`——那会让日志分不清"用户说的"和"系统知道的"，才是失真。
      if (m.source === "user-steering" && !steeringNoteAdded) {
        steeringNoteAdded = true;
        const note: Message = { role: "user", content: [{ type: "text", text: STEERING_NOTE }] };
        this.session.append("developer/message", { message: note }, { op: "append" });
        this.emit("steering/note", {});
      }

      const blocks: Block[] = [{ type: "text", text: m.text }];
      for (const image of m.images ?? []) blocks.push({ type: "image", image });
      const message: Message = { role: "user", content: blocks };
      this.session.append(
        "user/message",
        { message, ...(m.source ? { source: m.source } : {}) },
        { op: "append" },
      );
      this.emit("user/message", {
        text: m.text,
        source: m.source,
        ...(m.images && m.images.length > 0 ? { images: m.images.length, imageMetas: m.images } : {}),
      });

      // goal 自动续行轮：**被接纳的** goal 来源 user 消息才消耗轮次（DSH 同义：
      // 只在进入历史时计数；被取消/陈旧的预留不计数）。人类消息不消耗。
      if (m.source === "goal") {
        const goal = readGoal(this.session.log);
        if (goal && goal.phase === "active") {
          const next = {
            ...goal,
            revision: goal.revision + 1,
            roundsStarted: goal.roundsStarted + 1,
            updatedAt: new Date().toISOString(),
          };
          this.session.append("goal/change", { goal: next });
          this.emit("goal/round-started", { goalId: next.id, round: next.roundsStarted, max: next.maxGoalRounds });
        }
      }

      // 关键词提示：只提醒，不代替模型判断。
      // 子代理完成通知不参与 —— 它可能带着子代理正文，里面出现"重要"之类的词会造成误报。
      if (m.source !== "subagent-settled" && shouldHintAnchor(m.text)) {
        const hint: Message = { role: "user", content: [{ type: "text", text: ANCHOR_HINT_TEXT }] };
        this.session.append("developer/message", { message: hint }, { op: "append" });
        this.emit("anchor/hint", {});
      }
    }
  }

  /**
   * 把运行时上下文拼在消息**末尾**。
   *
   * 它是**派生视图**：每次请求临时构造，不写进 surface。三个理由（见 runtime-context.ts 头注释）：
   * 尾部易变信息不动稳定前缀（缓存友好）、历史不会堆重复提醒、压缩不会碰它。
   */
  private withRuntimeContext(messages: Message[]): Message[] {
    if (!this.runtimeContextEnabled) return messages;
    const now = this.clock();
    const elapsedMs = this.lastRequestAt !== undefined ? now.getTime() - this.lastRequestAt : undefined;
    this.lastRequestAt = now.getTime();
    const built = buildRuntimeContext({
      now,
      timeZone: this.timeZone,
      cwd: this.session.meta.cwd,
      platform: process.platform,
      policy: this.policyName,
      model: this.reqCfg.model,
      turn: this.turn,
      step: this.step,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      // todo：从**日志**折叠当前清单（不是从历史消息里找）→ 抗压缩。
      // 没有清单时传 null，运行时上下文里不会多出空段落。
      todos: readTodos(this.session.log),
      // goal：同样的原则 —— 目标语义不能被压缩摘要扭曲。
      goal: readGoal(this.session.log),
      // plan mode：只在激活时注入（退出后不占 token）
      planMode: readPlanMode(this.session.log),
      sandbox: projectSandbox({ ...this.sandboxConfig, mode: this.effectiveSandboxMode() }),
    });
    this.noteRuntimeContext(built, now);
    return [...messages, { role: "user", content: [{ type: "text", text: built.text }] }];
  }

  /**
   * 内容变化时落一条**非 surface** 的 `runtime/context`。
   *
   * 不变量：任何一次请求都能用"该请求之前最后一条 runtime/context"重建出当时注入的内容。
   * 所以日志仍是唯一真源 —— 提醒本身不占 surface，但它注入过什么是有账的。
   */
  private noteRuntimeContext(built: RuntimeContextResult, now: Date): void {
    if (this.lastRuntimeContextText === built.text) return;
    this.lastRuntimeContextText = built.text;
    this.session.append("runtime/context", { text: built.text, ...built.fields, at: now.toISOString() });
    this.emit("runtime/context", {
      time: built.fields.time,
      policy: built.fields.policy,
      chars: built.text.length,
      first: this.runtimeContextLogCount === 0,
    });
    this.runtimeContextLogCount++;
  }

  /**
   * 把持久指令前言拼在消息**最前面**。
   *
   * 为什么在尾：对齐 DSH —— 基线「仅追加，位于现有可复用前缀之后」。
   * （Claude Code 的 CLAUDE.md 反而在 messages[0]；我们跟 DSH，因为纯追加不动前缀，
   * 语义上也和 DSH 模板一致："工作区指令不覆盖用户当面要求"。）
   * 为什么不写进 surface：它每轮重算，写进历史会堆重复；变化由 `context/preamble` 记账。
   */
  private withPreamble(messages: Message[]): Message[] {
    if (!this.preambleSource) return messages;
    const built = this.preambleSource();
    if (!built.text) return messages;
    this.notePreamble(built);
    const message = preambleMessage(built);
    if (!message) return messages;
    // **追加在末尾**（用户消息之后）—— 对齐 DSH 的基线语义：
    //   「仅追加，位于现有可复用前缀之后」；模板里也写"不覆盖用户指令"。
    // 和运行时上下文的关系：前言在前、运行时上下文在后（稳定的在前、易变的在后，
    // 这样改前言只影响它自己之后的那一小段）。两者相邻，适配器会合并成一条 user 消息。
    return [...messages, message];
  }

  /** 前言内容变化时落一条**非 surface** 审计事件（和 runtime/context 对称）。 */
  private notePreamble(built: PreambleResult): void {
    if (this.lastPreambleHash === built.hash) return;
    this.lastPreambleHash = built.hash;
    this.session.append("context/preamble", {
      hash: built.hash,
      text: built.text,
      blocks: built.blocks.length,
      chars: built.text.length,
    });
    this.emit("context/preamble", {
      hash: built.hash,
      blocks: built.blocks.length,
      chars: built.text.length,
      first: this.preambleLogCount === 0,
    });
    this.preambleLogCount++;
  }

  /** 从当前 surface **重新**投影并构建请求。每次尝试都调用（压缩后视图会变）。 */
  private buildRequest(): {
    request: LlmRequest;
    messageCount: number;
    toolsEstimate: number;
    envelopeSig: string;
    estimatedTokens: number;
    requestChars: number;
  } {
    const messages = this.withRuntimeContext(this.withPreamble(this.session.deriveMessages()));
    const tools = this.registry.list();
    const request: LlmRequest = {
      model: this.reqCfg.model,
      maxTokens: this.reqCfg.maxTokens,
      temperature: this.reqCfg.temperature,
      messages,
      tools,
      ...(this.signal ? { signal: this.signal } : {}),
    };
    const toolsEstimate = this.meter.estimateTools(tools);
    return {
      request,
      messageCount: messages.length,
      toolsEstimate,
      envelopeSig: TokenMeter.envelopeSignature(messages, tools),
      estimatedTokens: toolsEstimate + this.meter.estimate(messages),
      requestChars: TokenMeter.countChars(messages),
    };
  }

  // ───────────────────────── 系统提示词（0.5） ─────────────────────────

  /** 当前装配出来的系统提示词（供 CLI/Web 展示段位，纯读）。 */
  get systemPromptInfo():
    | { text: string; sections: AssembledPrompt["sections"]; hash: string; admissions: number }
    | undefined {
    const assembled = this.assembleSystemPrompt();
    if (!assembled) return undefined;
    return { ...assembled, admissions: this.systemPromptAdmissions };
  }

  /** 纯函数：按当前工具集/策略/cwd 装配。不传注册表也不传覆盖时返回 undefined（兼容旧行为）。 */
  private assembleSystemPrompt(): AssembledPrompt | undefined {
    if (this.systemPromptOverride !== undefined) return overrideSystemPrompt(this.systemPromptOverride);
    if (!this.systemPromptRegistry) return undefined;
    return this.systemPromptRegistry.assemble({
      cwd: this.session.meta.cwd,
      platform: process.platform,
      policy: this.policyName,
      model: this.reqCfg.model,
      tools: this.registry.list(),
      agent: {
        id: this.id,
        depth: this.depth,
        kind: this.kind,
        ...(this.parentId ? { parentId: this.parentId } : {}),
        ...(this.displayName ? { name: this.displayName } : {}),
        ...(this.roleLabel ? { roleLabel: this.roleLabel } : {}),
      },
      // 压缩/剪枝不是工具，但会改变提示词里"上下文纪律"那一段；缺省视为都开，
      // 这里传真实配置，让 `HARNESS_COMPACT_THRESHOLD=0` / `HARNESS_PRUNE_THRESHOLD=0` 时该段正确消失。
      features: {
        compaction: this.compactThreshold > 0,
        pruneResults: this.pruneThreshold > 0,
        leadCoordinator: this.leadCoordinator,
      },
    });
  }

  /**
   * 每步装配一次；**只有文本变了才追加一条新的 `system/message`**。
   *
   * 为什么每步装配：工具集（子代理 keepOnly、主 agent 事后加工具）、策略（REPL 里可改）、
   * cwd 都可能变。装配是纯函数，每步跑没有代价 —— 与"重试"形成对照：
   * **装配是读（可重复），准入是写（一次性）。**
   *
   * 为什么变化才落：历史里不该堆 N 份相似快照；旧快照留在日志里可审计，
   * 而投影只保留最新那份（session.deriveMessages 负责）。
   */
  private admitSystemPrompt(): void {
    const assembled = this.assembleSystemPrompt();
    if (!assembled) return;
    if (assembled.text === this.lastSystemPromptText) return;
    this.lastSystemPromptText = assembled.text;
    const message: Message = { role: "system", content: [{ type: "text", text: assembled.text }] };
    this.session.append(
      "system/message",
      { message, sections: assembled.sections, hash: assembled.hash },
      { op: "append" },
    );
    this.emit("system/prompt", {
      hash: assembled.hash,
      chars: assembled.text.length,
      sections: assembled.sections.map((s) => s.id),
      first: this.systemPromptAdmissions === 0,
    });
    this.systemPromptAdmissions++;
  }

  private async stepOnce(claimed: { text: string; source?: string }[]): Promise<StepEndReason> {
    // 系统提示词先准入（必须早于本题的用户消息，否则系统消息会排在用户消息后面）
    this.admitSystemPrompt();

    const turn = this.turn;
    const step = this.step;
    /** 每次尝试重算的计量快照（把**成功那次**的值带出去） */
    let requestChars = 0;
    let toolsEstimate = 0;
    let envelopeSig = "";
    let emittedThisAttempt = 0;

    const failureRecord = (info: { failure: { code: string; message: string; status?: number } }) => ({
      code: info.failure.code,
      message: info.failure.message,
      ...(info.failure.status !== undefined ? { status: info.failure.status } : {}),
    });

    // ── a~d) 输入准入 → 熔断闸门 → 压缩检查 → 投影 → 请求 ──
    //
    // **重试重跑这一段**，而不是把请求冻住重发。理由：两次尝试之间可能发生了压缩（surface 变了），
    // 冻结的请求会拿过期视图去请求。官方同样每次重新 prepare，只用一个 isFirst 守卫保证输入只准入一次。
    /** 进请求前先记一下状态：成功回来时才知道该不该报"恢复了" */
    const breakerWasOpen = this.breaker.state() !== "closed";

    /**
     * 失败计数（**按尝试**，不按整步）。
     *
     * 第一版是在 `onGiveUp` 里数一次——那意味着阈值 3 要"3 个整步 × 最多 6 次请求 = 18 次请求"
     * 才打开，而第 6 次失败就已经证明下游坏了。对照 Claude Code（`MAX_529_RETRIES=3` 数的是
     * **尝试次数**）之后改成每次失败都数。
     *
     * 口径仍然守住一条：**只数"下游真的坏了"的失败**（`retryable`），
     * 配置类永久失败（AUTH/QUOTA/请求格式/上下文超限）不数——否则熔断会把"你该改配置"
     * 说成"上游不稳"，又是错误理由。
     */
    const countFailure = (
      failure: RetryGiveUpInfo["failure"] | RetryScheduledInfo["failure"],
      reason?: string,
    ): void => {
      if (!failure.retryable) return;
      // Retry-After 是服务器给的"什么时候再来"，比我们拍的固定冷却更可信
      this.breaker.recordFailure(failure.retryAfterMs);
      const snap = this.breaker.snapshot();
      this.emit("breaker/failure", {
        ...snap,
        code: failure.code,
        ...(reason !== undefined ? { reason } : {}),
      });
      if (snap.state === "open") {
        this.session.append("breaker/open", { ...snap, code: failure.code, turn, step });
        this.emit("breaker/open", { ...snap, code: failure.code });
      }
    };

    const response = await withRetry<LlmResponse>({
      policy: this.retryPolicy,
      ...(this.signal ? { signal: this.signal } : {}),
      run: async ({ attempt, isFirst }) => {
        // **准入必须排在闸门之前**：熔断只该阻止"发请求"，不该让用户的话从日志里消失。
        // （第一版把闸门放在 `withRetry` 外面，一旦熔断，这条输入就没落盘——违反"发言必留痕"。）
        if (isFirst) this.admitInputs(claimed);

        // 熔断闸门放在**每一次尝试**上：打开后连重试都不该再打。
        if (!this.breaker.canPass()) {
          const snap = this.breaker.snapshot();
          // 落一条非 surface 事件：日志要能解释"这一轮为什么立刻就失败了"，
          // 否则事后只能看到一个 error 理由，看不出它根本没发请求。
          this.session.append("breaker/rejected", { ...snap, turn, step, attempt });
          this.emit("breaker/rejected", { ...snap, turn, step, attempt });
          const err = new Error(
            `上游熔断中：连续 ${snap.failures} 次请求失败，约 ${Math.ceil(snap.remainingMs / 1000)} 秒后才允许重试；` +
              `这次没有再发请求（省下一次超时 + 退避）。`,
          );
          // 单独的失败码：日志/事件里能一眼区分"熔断拦的"和"真的请求失败了"
          Object.assign(err, { code: "BREAKER_OPEN" });
          throw err;
        }

        // 每次尝试都做压力检查：上一次失败之后可能已经该压了
        await this.maybeCompact();
        if (this.signal?.aborted) throw abortError(this.signal);

        const built = this.buildRequest();
        requestChars = built.requestChars;
        toolsEstimate = built.toolsEstimate;
        envelopeSig = built.envelopeSig;
        this.emit("llm/request", {
          messages: built.messageCount,
          tools: this.registry.names(),
          logLength: this.session.logLength,
          nodeCount: this.session.nodeCount,
          estimatedTokens: built.estimatedTokens,
          toolsTokens: built.toolsEstimate,
          attempt,
        });

        emittedThisAttempt = 0;
        return this.llm.stream(built.request, (text) => {
          emittedThisAttempt += text.length;
          // attempt 带出去：Web UI 可以按尝试身份丢弃上一次作废的半截文本
          this.emit("assistant/delta", { text, attempt });
        });
      },
      emittedChars: () => emittedThisAttempt,
      onRetry: (info) => {
        this.stats.llmRetries++;
        // 每一次失败的尝试都算一次熔断计数（不是等整步 give-up 才算）
        countFailure(info.failure);
        const record = {
          turn,
          step,
          retry: info.retry,
          maxRetries: info.maxRetries,
          delayMs: info.delayMs,
          failure: failureRecord(info),
          discardedChars: info.discardedChars,
        };
        // 失败 attempt **落盘但不上 surface**：日志能解释"这一轮为什么发了几次请求"，
        // 而失败内容永远不进 derived messages —— 模型不知道重试存在。
        this.session.append("assistant/attempt", record);
        // 官方把"已排定的重试"在**等待之前**落盘：崩溃/取消不会留下看不见的重试
        this.session.append("llm/retry", record);
        this.emit("llm/retry", record);
      },
      onRetryStarted: (info) => {
        this.session.append("llm/retry-started", { turn, step, retry: info.retry });
      },
      onGiveUp: (info) => {
        // 最后一次尝试的失败也要计数（前面每次失败都记在 onRetry 里，
        // 只有"没排重试就放弃"的那一次会落到这里）
        countFailure(info.failure, info.reason);
        this.session.append("assistant/attempt", {
          turn,
          step,
          retry: info.attempt,
          failure: failureRecord(info),
          gaveUp: info.reason,
          ...(info.providerDelayMs !== undefined ? { providerDelayMs: info.providerDelayMs } : {}),
        });
        this.emit("llm/retry-give-up", {
          code: info.failure.code,
          reason: info.reason,
          ...(info.providerDelayMs !== undefined ? { providerDelayMs: info.providerDelayMs } : {}),
        });
      },
    });
    // 成功回来：闭合熔断；如果之前是打开/半开，报一条"恢复了"（否则没人知道它自己好了）
    this.breaker.recordSuccess();
    if (breakerWasOpen) this.emit("breaker/closed", this.breaker.snapshot());

    this.stats.usage.input += response.usage.input;    this.stats.usage.output += response.usage.output;
    this.stats.usage.cacheRead = (this.stats.usage.cacheRead ?? 0) + (response.usage.cacheRead ?? 0);

    // 真实 usage 回填：扣掉工具 schema 开销后学习字符系数；同时记下 envelope 锚点
    this.meter.observe(response.usage, requestChars, {
      toolsEstimate,
      signature: envelopeSig,
    });
    this.emit("meter", this.meter.report());

    // ── e) assistant 落日志 ──
    const assistantMessage: Message = { role: "assistant", content: response.blocks };
    this.session.append("assistant/message", { message: assistantMessage }, { op: "append" });
    this.emit("assistant/message", {
      text: response.blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join(""),
      toolCalls: response.blocks.filter((b) => b.type === "tool-call").map((b) => (b as { name: string }).name),
      usage: response.usage,
      stopReason: response.stopReason,
    });

    if (response.stopReason === "max_tokens") {
      this.settleTruncatedCalls(response.blocks);
      return { kind: "max-tokens" };
    }

    const toolCalls = response.blocks.filter((b): b is Extract<Block, { type: "tool-call" }> => b.type === "tool-call");
    if (toolCalls.length === 0) return { kind: "completed" };

    // ── f) 逐个过策略检查点，再执行 ──
    const approved: Extract<Block, { type: "tool-call" }>[] = [];
    const preResults: Extract<Block, { type: "tool-result" }>[] = [];
    /** 本批命中的重复提醒 —— 要等所有工具结果落盘之后才能注入 */
    const repeatReminders: string[] = [];

    for (const call of toolCalls) {
      this.stats.toolCalls++;
      const tool = this.registry.get(call.name);
      this.emit("tool/call", { id: call.id, name: call.name, input: call.input, risk: tool?.risk ?? "exec" });

      // 参数 JSON 就没成形：比"类型不对"更早一类，单列一条结果。
      // 放在策略检查点**之前** —— 一个连参数都没成形的调用，不该消耗围栏/审批的注意力，
      // 也不该被记成"被策略拒绝"（那又是给错理由）。
      if (call.inputError) {
        preResults.push({
          type: "tool-result",
          toolCallId: call.id,
          content: unparsableArgsText(call.name, call.inputError),
          isError: true,
        });
        continue;
      }

      // 重复调用保护：只观察，不推翻。
      // 计数放在策略检查点之前 —— 被拒的调用也算一次，模型反复撞同一堵墙正是最该打断的循环。
      // 但坏参数（inputError）不参与计数：那类调用已经有自己更精确的说明，不叠加噪音。
      const reminder = this.repeat.observe(call.name, call.input);
      if (reminder) {
        repeatReminders.push(reminder.text);
        this.emit("repeat/reminder", { tool: reminder.tool, count: reminder.count, kind: reminder.kind });
      }

      // 类型/必填校验同样放在策略检查点**之前**。
      // 否则 `policy=ask` 下一个注定失败的 write 会先弹审批，模型拿到的是「用户拒绝」——
      // 理由又错了。注册表在 execute() 里还会再验一次（防直接调用方绕过），那是纵深不是重复。
      const invalidArgs = this.registry.validate(call.name, call.input);
      if (invalidArgs) {
        preResults.push({
          type: "tool-result",
          toolCallId: call.id,
          content: invalidArgs.content,
          isError: true,
        });
        continue;
      }

      // 沙箱粗粒度守卫：read-only 下非只读工具（且自己不处理沙箱的）直接拒绝。
      // fs/shell 是 sandboxAware（它们自己会做路径/后端检查并给升权提示），这里只兜底 MCP/net 等。
      const sandboxMode = this.effectiveSandboxMode();
      if (sandboxMode === "read-only" && tool && tool.risk !== "read" && tool.sandboxAware !== true) {
        preResults.push({
          type: "tool-result",
          toolCallId: call.id,
          content: `${sandboxDenialMarker(sandboxMode)} 工具 ${call.name}（risk=${tool.risk}）在 read-only 沙箱下被拒绝。
${escalationHintMarker("tool call")}`,
          isError: true,
        });
        continue;
      }
      let decision: PolicyDecision;
      try {
        // 计划模式：严格只读守卫（我们的收紧；DSH 只做软引导，靠提示词+沙箱）。
        // 放在策略之前：拒绝理由要说"计划模式"，而不是让用户以为是自己没权限。
        const planMode = readPlanMode(this.session.log);
        if (this.planModeStrict && planMode.active && tool?.risk !== "read") {
          decision = {
            action: "deny" as const,
            reason:
              `计划模式只读：工具 ${call.name}（risk=${tool?.risk ?? "?"}）不能在计划模式下执行。` +
              `先调研并用 exit_plan_mode 提交计划，获批准后再执行。`,
          };
        } else {
          decision = await this.policy({ tool, input: call.input, cwd: this.session.meta.cwd });
        }
      } catch (err) {
        decision = { action: "deny" as const, reason: `策略异常：${(err as Error).message}` };
      }

      if (decision.action === "deny") {
        preResults.push({
          type: "tool-result",
          toolCallId: call.id,
          content: `[被策略拒绝] ${decision.reason}`,
          isError: true,
        });
        continue;
      }

      if (decision.action === "ask") {
        // id 由循环生成并随事件发出：Web 端靠它把"用户点击"对应回这次等待
        const approvalId = newId("ap");
        this.emit("approval/required", {
          id: approvalId,
          name: call.name,
          risk: tool?.risk,
          input: call.input,
          reason: decision.reason,
          ...(decision.escapePath ? { escapePath: decision.escapePath } : {}),
          ...(decision.rememberScope ? { rememberScope: decision.rememberScope } : {}),
        });
        const answer = await this.approvals.ask({
          id: approvalId,
          name: call.name,
          risk: tool?.risk ?? "exec",
          input: call.input,
          reason: decision.reason,
          ...(decision.escapePath ? { escapePath: decision.escapePath } : {}),
          ...(decision.rememberScope ? { rememberScope: decision.rememberScope } : {}),
        });
        this.emit("approval/resolved", { id: approvalId, name: call.name, approved: answer.approved, by: this.approvals.name });
        if (!answer.approved) {
          preResults.push({
            type: "tool-result",
            toolCallId: call.id,
            content: `[用户拒绝] ${answer.reason ?? "未批准"}`,
            isError: true,
          });
          continue;
        }
      }

      approved.push(call);
    }

    const executed =
      approved.length > 0
        ? await this.runner.execute(approved, {
            cwd: this.session.meta.cwd,
            sessionId: this.session.id,
            sandbox: this.sandboxContext(),
            ...(this.signal ? { signal: this.signal } : {}),
          })
        : [];

    // ── g) 结果按模型给出的顺序落日志 ──
    const byId = new Map(executed.map((r) => [r.toolCallId, r]));
    for (const call of toolCalls) {
      const r =
        byId.get(call.id) ??
        preResults.find((p) => p.toolCallId === call.id) ?? {
          type: "tool-result" as const,
          toolCallId: call.id,
          content: "错误：该调用没有产生结果（内部缺陷）",
          isError: true,
        };
      this.session.append(
        "tool/result",
        {
          callId: call.id,
          name: call.name,
          content: r.content,
          isError: r.isError === true,
          // 只存**元数据**（id/格式/尺寸），字节在附件目录里；base64 绝不进日志。
          ...(r.images && r.images.length > 0 ? { images: r.images } : {}),
        },
        { op: "append" },
      );
      this.emit("tool/result", {
        name: call.name,
        content: r.content,
        isError: r.isError === true,
        ...(r.images && r.images.length > 0 ? { images: r.images.length, imageMetas: r.images } : {}),
      });
    }

    // ── g2) 工具登记过的锚点，现在才落地 ──
    //     必须在本批次所有 tool/result 之后，否则会切断 tool_use / tool_result 的邻接关系。
    const flushed = this.session.flushAnchors();
    if (flushed > 0) this.emit("anchor/flushed", { count: flushed });

    // ── g3) 重复调用提醒 ──
    //     和锚点同一个理由：不能在批次中途插进 surface，否则 tool_use / tool_result 不再邻接。
    //     也**不改写**工具结果本身 —— 提醒是"附加事实"，不是"替换结论"。
    for (const text of repeatReminders) {
      const message: Message = { role: "user", content: [{ type: "text", text }] };
      this.session.append("developer/message", { message }, { op: "append" });
    }

    // ── h) null = 还欠一次模型请求 ──
    return null;
  }

  // ───────────────────────── 截断收尾 ─────────────────────────

  /**
   * 输出被截断（`stop_reason = max_tokens`）时，模型可能**已经吐出了 tool-use 块**，
   * 但循环不会执行它们。这时必须给每个未执行的调用补一条 `tool-result`。
   *
   * 否则日志里就留下"有调用、无结果"的孤儿：投影出来的 `assistant(tool_use)` 找不到
   * 配对的 `tool_result`，**真实 API 会 400**。这是 02 笔记「半截历史」那个 bug 的
   * 第二个入口 —— 上次从"中断"漏进去，这次从"截断"漏进去。
   *
   * 顺带记一句：这不是"补个空结果糊过去"，而是把**事实**写进日志：
   * 那次调用确实没执行，原因是请求被截断。模型下一轮据此重新发即可。
   */
  private settleTruncatedCalls(blocks: Block[]): void {
    let settled = 0;
    for (const block of blocks) {
      if (block.type !== "tool-call") continue;
      this.session.append(
        "tool/result",
        { callId: block.id, name: block.name, content: TRUNCATED_RESULT, isError: true },
        { op: "append" },
      );
      this.emit("tool/result", { name: block.name, content: TRUNCATED_RESULT, isError: true });
      settled++;
    }
    if (settled > 0) {
      this.emit("notice", {
        level: "warn",
        message: `输出被截断，已为 ${settled} 个未执行的工具调用补上结果（避免半截历史）`,
      });
    }
  }

  // ───────────────────────── 压缩 ─────────────────────────

  /**
   * 自适应的保留量。
   *
   * 固定"保留最近 N 条"有个隐患：如果这 N 条本身就超预算，
   * 压缩就会每步都触发、却永远压不到阈值以下（压缩抖动）。
   * 所以这里从配置值开始往下缩，直到保留区自己明显低于阈值。
   */
  private adaptiveKeepLast(trigger: number): number {
    const nodes = this.session.nodes;
    const start = Math.max(1, this.compactKeepLast);
    for (let keep = start; keep >= 1; keep--) {
      const from = Math.max(1, nodes.length - keep);
      let cost = 0;
      for (let i = from; i < nodes.length; i++) {
        const m = this.session.deriveEventMessage(this.session.log[nodes[i]]);
        if (m) cost += this.meter.estimate([m]);
      }
      if (cost < trigger * 0.8) return keep;
    }
    return 1;
  }

  /**
   * 滚动压缩是否到期。返回配置的 K（到期）或 0（不到期/关闭）。
   *
   * 为什么需要它：阈值压缩只在"上下文快满"时才动手。长任务里可能出现
   * "一直活着但每轮都不够满"的会话 —— 历史越滚越长，检查点永远不刷新。
   * 滚动压缩按轮数定期把历史收成检查点，让"压缩"从被动救火变成主动维护。
   *
   * 安全边界（都是刻意的）：
   *   - 默认关闭（`COMPACT_ROLLING_TURNS = 0`），不设 env 时行为与旧版完全一致；
   *   - 显式关掉压缩（`compactThreshold <= 0`）时滚动也不生效，不偷偷压；
   *   - 同一轮只尝试一次：否则这一步压完、下一步又到期，会把上下文反复剁碎；
   *   - 失败/跳过也重置计时：历史还不够长时不会每轮都试一次。
   *
   * 配置走 env `HARNESS_COMPACT_ROLLING_TURNS`（不扩展 config 类型）。
   */
  private rollingCompactDue(): number {
    if (this.compactThreshold <= 0) return 0;
    const everyTurns = resolveCompactRollingTurns();
    if (everyTurns <= 0) return 0;
    if (this.turnsSinceCompaction < everyTurns) return 0;
    if (this.lastRollingCompactTurn === this.turn) return 0;
    // 先打标记：这一轮已尝试过（即便后面 compact() 判定区间不足，也不在同轮重试）
    this.lastRollingCompactTurn = this.turn;
    return everyTurns;
  }

  private async maybeCompact(): Promise<void> {
    const trigger = this.contextBudget * this.compactThreshold;
    // 阈值 <= 0 = 显式关闭压缩（`HARNESS_COMPACT_THRESHOLD=0`，系统提示词里 features.compaction
    // 也按这个口径判断）。**滚动压缩不许偷偷打开它** —— "功能关掉"和"压力还没到"是两回事。
    if (trigger <= 0) return;
    // 压力 = 工具 schema + 消息预测，与上次实测取大（实测是下界，保证不漏压）
    const tools = this.registry.list();
    let tokens = this.meter.pressure(this.session.deriveMessages(), tools);
    // 滚动压缩（P1）：压力没到阈值也允许按"每 K 轮"主动压一次。
    // 默认关闭；阈值压缩的原有路径完全不受影响。返回 0 = 未到期。
    const rollingTurns = this.rollingCompactDue();
    const rolling = rollingTurns > 0;
    if (tokens < trigger && !rolling) return;

    // ── ① 先做确定性剪枝：不花模型钱，效果往往一刀就够 ──
    if (this.pruneThreshold > 0) {
      const pruned = pruneToolResults(this.session, {
        config: {
          thresholdChars: this.pruneThreshold,
          headChars: this.pruneHeadChars,
          tailChars: this.pruneTailChars,
        },
        // 影子计价用同一个计量器，保证日志里的 shadowedTokenCount 与压缩决策同源
        estimateMessage: (m) => this.meter.estimate([m]),
      });
      if (pruned.pruned > 0) {
        this.emit("prune", {
          pruned: pruned.pruned,
          charsBefore: pruned.charsBefore,
          charsAfter: pruned.charsAfter,
          details: pruned.details.length,
        });
        // 上下文刚被缩小：清掉实测下界，否则会用一个过时的最大值反复触发
        this.meter.invalidate();
        const after = this.meter.pressure(this.session.deriveMessages(), tools);
        this.emit("notice", { level: "info", message: `剪枝后上下文 ≈${after} tokens` });
        tokens = after;
        // 剪枝之后已经降下来了，就不必再花一次模型调用去摘要
        // （滚动压缩到期时仍然要压：它的目的就是"定期把历史收成检查点"，与压力无关）
        if (tokens < trigger && !rolling) return;
      }
    }

    // ── ② 防抖：自上次压缩后没有新增日志就不重复压 ──
    //    否则会每步都压一次，却因为保留区本身超预算而永远压不下去。
    if (this.session.logLength === this.lastCompactionLogLength) {
      this.emit("notice", { level: "warn", message: "上下文仍超阈值，但自上次压缩后没有新增内容，跳过重复压缩" });
      // 滚动压缩的这次"到期"就算用掉了：没有新内容，下一轮 K 轮后再说
      if (rolling) this.turnsSinceCompaction = 0;
      return;
    }

    // ── ③ 还是超阈值（或滚动到期），才走模型摘要 ──
    const keepLast = this.adaptiveKeepLast(trigger);
    this.emit("notice", {
      level: "info",
      message: rolling
        ? `滚动压缩到期（每 ${rollingTurns} 轮一次），上下文 ≈${tokens} tokens，开始压缩（保留 ${keepLast} 个节点）`
        : `上下文 ≈${tokens} tokens，超过阈值 ${Math.round(trigger)}，开始压缩（保留 ${keepLast} 个节点）`,
    });

    const result = await compact(this.session, {
      keepLast,
      minShadow: 2,
      summarize: async (region) => {
        const text = await this.llm.complete({
          model: this.reqCfg.model,
          system: COMPACTION_INSTRUCTION,
          // 纯文本转录：避免把 tool_use 发给 DeepSeek 时触发 thinking 回传校验（400）
          messages: asPlainTextMessages(region),
          maxTokens: 4096,
        });
        if (!text.trim()) throw new Error("摘要模型返回空内容");
        return text;
      },
    });

    if (result.compacted) {
      this.stats.compactions++;
      // 任何一次成功压缩（阈值触发的或滚动触发的）都重置滚动计时
      this.turnsSinceCompaction = 0;
      // 压缩后系统提示词必须**重建**：
      // 旧的 system 消息可能已经被压掉，投影会回落到第 0 号节点那份最初提示词
      // （工具自带说明会静默消失，还没有任何报错）。官方 DSH 的对应机制是
      // compaction → needsRebuild → 写一条 reset 系统消息替换 head。
      this.lastSystemPromptText = undefined;
      this.admitSystemPrompt();
      // 记录水位：自这次压缩之后没有新增日志，就不再重复压
      this.lastCompactionLogLength = this.session.logLength;
      // 上下文刚被压缩：清掉实测下界，避免用旧的大值继续触发
      this.meter.invalidate();
      this.emit("compaction", {
        regions: result.regions,
        shadowed: result.shadowed,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        logLength: this.session.logLength,
        nodeCount: this.session.nodeCount,
        protectedNodes: this.session.protectedSeqs.length,
      });
      // 记忆蒸馏：压缩 = 信息离开视野的那一刻，把原文交给装配层沉淀成 L1。
      // **同步回调、内部自己 fire-and-forget** —— 蒸馏要调 LLM，绝不能拖慢这一轮。
      if (this.onCompacted && result.shadowedSeqs && result.shadowedSeqs.length > 0) {
        try {
          this.onCompacted({
            session: this.session,
            shadowedSeqs: result.shadowedSeqs,
            regions: result.regions,
          });
        } catch (err) {
          // 蒸馏失败绝不能让压缩本身变成错误
          this.emit("notice", {
            level: "warn",
            message: `记忆蒸馏回调失败：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    } else {
      // 滚动触发的这次尝试也算一个周期：否则历史还不够长时会每轮都试一次、每次都只报"跳过"
      if (rolling) this.turnsSinceCompaction = 0;
      this.emit("notice", {
        level: "warn",
        message: `${rolling ? "滚动压缩" : "压缩"}跳过：${result.reason}`,
      });
    }
  }
}
// ─────────────────────── 滚动压缩配置（env，不改 config 类型） ───────────────────────

/**
 * 滚动压缩的默认间隔（轮）：0 = 关闭。
 *
 * 打开方式：`HARNESS_COMPACT_ROLLING_TURNS=8` —— 每 8 轮至少尝试压缩一次。
 * 默认关是刻意的：压缩要花一次模型调用、且会改变上下文形状，不设 env 时
 * 必须与旧版行为**完全一致**（既有阈值压缩路径不受影响）。
 */
export const COMPACT_ROLLING_TURNS = 0;

type EnvLike = Record<string, string | undefined>;

/** 读取滚动压缩间隔（轮）；未设置 / 非法 / 负数一律回落到默认（关闭）。 */
export function resolveCompactRollingTurns(env: EnvLike = process.env): number {
  const raw = env.HARNESS_COMPACT_ROLLING_TURNS;
  if (raw === undefined || raw.trim() === "") return COMPACT_ROLLING_TURNS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return COMPACT_ROLLING_TURNS;
  return Math.floor(n);
}

// ─────────────────────── 截断/中止辅助 ───────────────────────

/** 请求被截断时，给未执行的工具调用合成的那条结果。 */
const TRUNCATED_RESULT =
  "[请求被截断] 模型输出达到 max_tokens 上限，这次工具调用没有被执行。" +
  "如果你还需要它，请在下一条回复里重新完整地发出这次调用。";

/** 用户在你运行期间追加内容时，先给模型的系统旁白（用户原文另行原样落盘）。 */
const STEERING_NOTE =
  "以下这条是用户在任务**运行期间**追加的补充（不是新任务）。请结合已经完成的工作继续，" +
  "不要从头重来；如果它与先前的要求冲突，以这条补充为准。";

/**
 * 模型给的参数没能成为 JSON 对象时，回给模型的那段话。
 *
 * 文案放在 loop 层是有理由的：**这类错误属于"模型输出"，不属于"工具"**。
 * 类型不对是工具边界的事（`tools/validate.ts` 负责），参数根本没成形是模型那头的事。
 * 两层各管各的，才不会混成"缺少必填参数"那种错理由。
 */
function unparsableArgsText(toolName: string, error: { message: string; raw: string }): string {
  const capped = error.raw.length > 300;
  const preview = capped ? `${error.raw.slice(0, 300)}…` : error.raw;
  return (
    `工具 "${toolName}" 的入参不是合法的 JSON 对象，本次调用**没有执行**。\n` +
    `原因：${error.message}\n` +
    `你发出的参数原文（共 ${error.raw.length} 字符${capped ? "，下面是前 300" : ""}）：\n` +
    `${preview || "（空）"}\n` +
    `这通常是流式输出被截断造成的。请重新完整地发出这一次工具调用：` +
    `参数必须是合法、闭合的 JSON 对象（不是数组、字符串或 null）。\n` +
    `注意：问题不在参数内容，而在参数没成形 —— 不要改参数值去试。`
  );
}

/** 把 AbortSignal 的 reason 转成可读文本。 */
export function abortReason(signal: AbortSignal): string {
  const r = signal.reason;
  if (typeof r === "string" && r.length > 0) return r;
  if (r instanceof Error && r.message) return r.message;
  return "aborted";
}

/** 循环内部用的中止异常；turnOnce 会把它识别成 aborted 而不是 error。 */
function abortError(signal: AbortSignal): Error {
  const err = new Error(abortReason(signal));
  err.name = "AbortError";
  return err;
}