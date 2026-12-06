/**
 * 子代理中枢。
 *
 * 这一层证明了一件反直觉的事：**委派不需要新架构**。
 *
 *   1. `subagent` 只是一个普通工具 —— 它立刻返回 "started X"，不等待；
 *   2. 子代理是另一个 Agent 实例，跑**自己的完整 loop**（自己的 session、压缩、工具集）；
 *   3. 父级没有更多工具调用就收轮、变空闲（不阻塞、不轮询）；
 *   4. 子代理完成时，运行时往父级投递一条 `subagent-settled` 消息 → **开新的一轮**。
 *
 * 所以日志里"委派"表现为：**一次工具调用 + 一条延后到达的 user 消息**，
 * 而不是一次阻塞的函数返回。
 */

import { Agent } from "../core/loop.ts";
import { Session } from "../core/session.ts";
import { SESSIONS_DIR } from "../core/paths.ts";
import fs from "node:fs";
import path from "node:path";
import { ToolExecutor } from "../tools/executor.ts";
import type { RetryPolicy } from "../core/retry.ts";
import type { SystemPromptRegistry } from "../core/system-prompt.ts";
import type { PreambleResult } from "../core/preamble.ts";
import { SECTION_ORDERS, defaultSystemPromptRegistry, staticSection } from "../core/system-prompt.ts";
import type { ToolRegistry } from "../tools/index.ts";
import { resolvePreset, resolveThoroughness, PRESET_NAMES } from "./presets.ts";
import type { Preset, Thoroughness } from "./presets.ts";
import { narrowerMode } from "../core/sandbox.ts";
import type {
  ApprovalChannel,
  Emit,
  Llm,
  Message,
  Policy,
  SessionMeta,
  Tool,
  ToolOutcome,
  TurnEndReason,
  Usage,
} from "../domain/index.ts";

export interface HubOptions {
  llm: Llm;
  model: string;
  maxTokens: number;
  temperature: number;
  maxStepsPerTurn: number;
  contextBudget: number;
  compactThreshold: number;
  compactKeepLast: number;
  /** 工具结果剪枝阈值，0 = 关闭 */
  pruneThreshold?: number;
  pruneHeadChars?: number;
  pruneTailChars?: number;
  /** 重复调用保护阈值（子代理各有一条独立的链），空数组 = 关闭 */
  repeatThresholds?: readonly number[];
  repeatPreviewChars?: number;
  /** LLM 请求重试策略（子代理共用同一套） */
  retryPolicy?: Partial<RetryPolicy>;
  /** 运行时上下文（子代理也注入；策略名由父级传入） */
  runtimeContext?: boolean;
  policyName?: string;
  /**
   * 沙箱配置：**必须由装配层传**。
   *
   * 不传时 `Agent` 的库层默认是 `danger-full-access`——也就是说
   * "config 里配了 workspace-write，子代理却全盘可写"。装配层一直传了 `sandbox:`，
   * 但这里没有字段会被静默丢掉（fs/shell 工具的写边界就只剩策略围栏）。
   */
  sandbox?: import("../core/sandbox.ts").SandboxConfig;
  /** 计划模式下是否硬性只读（子代理同样受它约束）；缺省给 `Agent` 的默认值 true。 */
  planModeStrict?: boolean;
  /**
   * 子代理的系统提示词注册表**工厂**。
   *
   * 为什么是工厂不是实例：每个子代理要一份自己的注册表（再加 preset 的角色说明），
   * 共用一份会互相污染（`add` 会改到别人的段位表上）。
   */
  systemPrompt?: () => SystemPromptRegistry;
  /** 持久指令前言（规则/技能目录/按需 MCP 目录）：子代理也要有 */
  preamble?: () => PreambleResult;
  maxParallelToolCalls: number;
  /** 给子代理的基础工具集（不含 subagent 本身）。按会话构造，因为锚点工具要绑会话。 */
  baseTools: (session: Session) => ToolRegistry;
  policy: Policy;
  approvals: ApprovalChannel;
  emit: Emit;
  /** 默认 1：只有根能委派，子代理不能再往下派。 */
  maxDepth: number;
  /**
   * 长期员工往下委派的上限（默认 2）。
   *
   * 员工本身 depth=1，所以它的子代理是 depth=2；它的子代理不能再往下派。
   * 这里按**父级 kind** 选择上限，而不是简单调大 `maxDepth` ——
   * 否则根的子代理也会被允许继续委派，行为就变了。
   */
  memberMaxDepth?: number;
  /** 同时活跃的子代理上限。 */
  maxConcurrent: number;
  /**
   * 子代理报告审核（默认关闭；装配层按配置打开）。
   *
   * 关掉它，子代理的结论就会**原样**转交给父级 —— 跑偏的子代理会直接污染父级判断。
   * 打开后多花一次小调用（只喂"任务 + 报告"），换一句"这份报告可不可信"。
   */
  review?: boolean;
  /**
   * 子代理报告转交给父级时，正文最多带多少字符（0 = 不限）。
   *
   * 超出的部分**不丢**：完整报告落盘到 `<reportDir>/<name>-<sessionId>.md`，
   * 通知里给出路径 + 子代理会话 id，父级可以 `read_file` 或 `session_read` 拿全文。
   * 为什么要有上限：一份 7000+ 字的报告直接进父级上下文，几步就把窗口吃掉；
   * 但只截断不落盘，父级就永远看不到结论的后半段（2026-12-01 的真实事故）。
   */
  reportMaxChars?: number;
  /** 完整报告的落盘目录（默认 `sessions/subagent-output`）；测试可注入临时目录 */
  reportDir?: string;
}

export interface StartRequest {
  parent: Agent;
  prompt: string;
  description: string;
  name?: string;
  fork: boolean;
  /** 角色档位：general / explore / plan */
  preset?: string;
  /** 深度档位：quick / medium / thorough */
  thoroughness?: string;
  /**
   * 动态收窄工具面：只保留这些工具（必须落在 preset 允许的范围内）。
   *
   * 预设是"角色级"的固定白名单，但同一个角色在不同任务里需要的工具可能更少 ——
   * 工具越少，模型的选择质量越高（笔记 04）。这条让父级能按任务临时再收一刀。
   */
  tools?: readonly string[];
  /**
   * **本次授予**的沙箱能力（可选）。
   *
   * 语义是"启动者决定子代理能做什么"，但**授予不能提权**：
   * 实际生效模式 = `narrowerMode(父级当前生效模式, 本字段)`。
   *   - 不传 = 授予父级当前的全部能力（默认，向后兼容）；
   *   - 传 `read-only` = 派一个只读子代理（哪怕父级全盘可写）；
   *   - 父级本身是 `read-only` 时传 `workspace-write` 也只得到 `read-only`。
   */
  sandbox?: import("../core/sandbox.ts").SandboxMode;
  /** 父级的中止信号：父级被取消时，子代理一起停（取消贯通）。 */
  signal?: AbortSignal;
}

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export class SubagentHub {
  private readonly opts: HubOptions;
  private readonly running = new Map<string, Agent>();
  /** 每个子代理自己的中断控制器（取消贯通 + interrupt_agent 用） */
  private readonly controllers = new Map<string, AbortController>();
  /** 所有创建过的子代理（含已完成的），便于观测与测试。 */
  readonly created: Agent[] = [];
  private waiters: Array<() => void> = [];
  /** 正在"把结果投递回父级"的数量（含父级因此新开的那一轮） */
  private pendingSettlements = 0;
  private counter = 0;

  constructor(opts: HubOptions) {
    this.opts = opts;
  }

  /** 某个父级还能不能继续往下派：员工是 2 层，子代理是 1 层（按 kind 判定，不看 depth 猜）。 */
  private depthLimitFor(parent: Agent): number {
    return parent.kind === "member" ? (this.opts.memberMaxDepth ?? 2) : this.opts.maxDepth;
  }

  /**
   * 子代理实际拿到的沙箱配置 = 父级当前生效能力 ∩ 本次授予。
   *
   * 三条都是刻意的：
   *   - **不传授予** → 继承父级当前能力（"子代理权限由启动它的 agent 赋予"的默认形态）；
   *   - **授予只能收窄不能放宽**（`narrowerMode`）：`read-only` 的父级授予不了 `workspace-write`，
   *     否则"授予"就成了绕过自身边界的通道；
   *   - 父级没有沙箱配置（纯内存/测试构造函数）时，退回 hub 的部署配置。
   */
  private grantedSandbox(parent: Agent, granted?: import("../core/sandbox.ts").SandboxMode): import("../core/sandbox.ts").SandboxConfig | undefined {
    const inherited = parent.effectiveSandbox ?? this.opts.sandbox;
    if (!inherited) return undefined;
    const ceiling = narrowerMode(inherited.mode, granted ?? inherited.mode);
    return { ...inherited, mode: ceiling };
  }

  /** 立刻返回子代理全名，真正的执行在后台。 */
  start(req: StartRequest): string {
    const parent = req.parent;
    const depth = parent.depth + 1;
    // 员工（长期）可以有自己的一层子代理；普通子代理仍然不能继续往下派。
    const depthLimit = this.depthLimitFor(parent);

    if (depth > depthLimit) {
      throw new Error(
        `委派深度超限（当前 ${parent.depth}，上限 ${depthLimit}）。` +
          `不要再调用 subagent，请直接自己完成这部分工作。`,
      );
    }
    if (this.running.size >= this.opts.maxConcurrent) {
      throw new Error(`并发子代理已达上限 ${this.opts.maxConcurrent}，请等现有子代理完成，或自己完成这部分。`);
    }

    const short = req.name ?? `agent-${++this.counter}`;
    if (!NAME_RE.test(short)) {
      throw new Error(`子代理名不合法："${short}"。要求：小写字母开头，只含小写字母/数字/连字符，1-32 位。`);
    }
    const full = parent.id === "lead" ? short : `${parent.id}/${short}`;
    if (this.running.has(full)) throw new Error(`子代理名 "${full}" 已被占用。`);

    // 预设与档位先校验：非法值要在启动前就拒绝，而不是让子代理跑起来才发现
    const preset = resolvePreset(req.preset);
    const thoroughness = resolveThoroughness(req.thoroughness);

    // 取消贯通：父级 abort → 子代理 abort（否则"按停"只是表面取消）。
    // 另加一个本子代理自己的 controller，给 interrupt_agent 用。
    const controller = new AbortController();
    this.controllers.set(full, controller);
    const signal = composeSignals(parent.abortSignal, req.signal, controller.signal);

    let child: Agent;
    try {
      child = this.buildChild({
        parent,
        full,
        depth,
        fork: req.fork,
        preset,
        thoroughness,
        ...(signal ? { signal } : {}),
        ...(req.tools && req.tools.length > 0 ? { tools: req.tools } : {}),
        ...(this.grantedSandbox(parent, req.sandbox) ? { sandbox: this.grantedSandbox(parent, req.sandbox) } : {}),
      });
    } catch (err) {
      this.controllers.delete(full);
      throw err;
    }

    this.running.set(full, child);
    const started = {
      name: full,
      parent: parent.id,
      depth,
      fork: req.fork,
      preset: preset.name,
      thoroughness,
      tools: preset.tools ? [...preset.tools] : undefined,
      description: req.description,
      active: this.running.size,
      // 子代理自己的会话 id：UI 靠它去拉"完整过程"（子代理的会话是独立落盘的）
      sessionId: child.session.id,
    };
    // 落进父级日志（非 surface）：刷新页面后还能重建子代理卡片
    parent.session.append("subagent/start", started);
    this.opts.emit("subagent/start", started);

    void this.settle(child, full, parent, req, preset);
    return full;
  }

  /** 等所有子代理及其结果投递都结束。CLI 用它保持进程存活。 */
  idle(): Promise<void> {
    if (this.running.size === 0 && this.pendingSettlements === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  /**
   * 同步跑一个子代理并等它完成（workflow 用）。
   *
   * 与 `start()` 的区别：不把结果投递回父级 inbox，而是直接把最终输出返回给调用方。
   * 因为调用方是脚本，不是父 agent —— workflow 的编排在脚本里，不在父级的下一轮里。
   */
  async runOnce(req: StartRequest, opts: { signal?: AbortSignal } = {}): Promise<{ name: string; status: string; output: string; usage: Usage }> {
    const parent = req.parent;
    const depth = parent.depth + 1;
    if (depth > this.opts.maxDepth) {
      throw new Error(`委派深度超限（当前 ${parent.depth}，上限 ${this.opts.maxDepth}）。`);
    }

    const short = req.name ?? `agent-${++this.counter}`;
    if (!NAME_RE.test(short)) {
      throw new Error(`子代理名不合法："${short}"。`);
    }
    const full = parent.id === "lead" ? short : `${parent.id}/${short}`;
    if (this.running.has(full)) throw new Error(`子代理名 "${full}" 已被占用。`);

    const preset = resolvePreset(req.preset);
    const thoroughness = resolveThoroughness(req.thoroughness);
    // 取消贯通：父级 abort → 子代理 abort（workflow 里还有脚本信号）
    const signal = composeSignals(parent.abortSignal, opts.signal);
    const child = this.buildChild({
      parent,
      full,
      depth,
      fork: req.fork,
      preset,
      thoroughness,
      ...(signal ? { signal } : {}),
      ...(this.grantedSandbox(parent, req.sandbox) ? { sandbox: this.grantedSandbox(parent, req.sandbox) } : {}),
    });

    this.running.set(full, child);
    this.opts.emit("subagent/start", {
      name: full,
      parent: parent.id,
      depth,
      fork: req.fork,
      preset: preset.name,
      thoroughness,
      description: req.description,
      active: this.running.size,
    });

    let status = "error";
    let output = "";
    try {
      const reason = await child.run(req.prompt);
      status = reason.kind;
      output = child.lastAssistantText();
    } catch (err) {
      output = err instanceof Error ? err.message : String(err);
    } finally {
      this.running.delete(full);
      this.opts.emit("subagent/settled", {
        name: full,
        status,
        preset: preset.name,
        outputChars: output.length,
        active: this.running.size,
      });
      this.check();
    }

    return { name: full, status, output, usage: child.stats.usage };
  }

  list(): Array<{ name: string; running: boolean }> {
    return [...this.running.entries()].map(([name, agent]) => ({ name, running: agent.isRunning }));
  }

  /**
   * 给一个**正在运行**的子代理追加一条消息（等价 steering：它下一步就能看到）。
   *
   * 为什么不新开一轮：新开一轮会让它重新规划，等于否定它已经做完的一半工作。
   */
  send(name: string, text: string): { ok: boolean; message: string } {
    const agent = this.running.get(name);
    if (!agent) return { ok: false, message: this.noSuchAgent(name) };
    if (!text.trim()) return { ok: false, message: "message 不能为空。" };
    void agent.deliver(text, "user-steering");
    return { ok: true, message: `已投递给 ${name}：它会在下一步看到这条补充（不会从头重来）。` };
  }

  /** 中止一个子代理（只停它，不影响父级和其他兄弟）。 */
  interrupt(name: string, reason?: string): { ok: boolean; message: string } {
    const controller = this.controllers.get(name);
    if (!controller) return { ok: false, message: this.noSuchAgent(name) };
    controller.abort(reason?.trim() || "被主代理中止");
    return { ok: true, message: `已中止 ${name}。` };
  }

  private noSuchAgent(name: string): string {
    const running = this.list().map((a) => a.name).join("、") || "（没有运行中的子代理）";
    return `没有正在运行的子代理 "${name}"。当前：${running}`;
  }

  /**
   * 把子代理的最终报告整理成"父级能直接用的那一份"。
   *
   * 短报告原样给；超长的**先落盘再截断**——完整文本留在磁盘上，
   * 通知里给出路径和子代理会话 id 两条取全文的路。
   */
  private deliverable(name: string, sessionId: string, text: string): SubagentDelivery {
    const max = this.opts.reportMaxChars ?? 12_000;
    if (max <= 0 || text.length <= max) {
      return { body: text, totalChars: text.length, sessionId, truncated: false };
    }
    const dir = this.opts.reportDir ?? path.join(SESSIONS_DIR, "subagent-output");
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${name.replace(/[^a-zA-Z0-9._-]/g, "_")}-${sessionId}.md`);
      fs.writeFileSync(file, text, "utf8");
      return { body: text.slice(0, max), totalChars: text.length, sessionId, truncated: true, spillPath: file };
    } catch {
      // 落盘失败也不能把报告吞掉：仍然截断，但通知里会说明"落盘失败"
      return { body: text.slice(0, max), totalChars: text.length, sessionId, truncated: true };
    }
  }

  /**
   * 审核子代理报告：只看"能不能直接采信"，不做润色。
   *
   * 失败时不阻断交付（fail-open），但把"没审成"写进通知 ——
   * 让父级知道这份报告**没有**经过审核。
   */
  private async review(req: StartRequest, output: string): Promise<SubagentReview | null> {
    if (!this.opts.review) return null;
    if (!output.trim()) return { ok: false, issues: "子代理没有给出任何结论" };
    try {
      const text = await this.opts.llm.complete({
        model: this.opts.model,
        system: REVIEW_SYSTEM,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: `任务：\n${req.prompt}\n\n子代理报告：\n${output.slice(0, 12_000)}` }],
          },
        ],
        maxTokens: 400,
      });
      return parseReview(text);
    } catch (err) {
      return { ok: true, issues: `审核调用失败，已放行：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  get activeCount(): number {
    return this.running.size;
  }

  // ─────────────────────── 内部 ───────────────────────

  private async settle(
    child: Agent,
    full: string,
    parent: Agent,
    req: StartRequest,
    preset: Preset,
  ): Promise<void> {
    let status: TurnEndReason["kind"] = "error";
    let output = "";
    try {
      const reason = await child.run(req.prompt);
      status = reason.kind;
      output = child.lastAssistantText();
    } catch (err) {
      status = "error";
      output = err instanceof Error ? err.message : String(err);
    }

    this.running.delete(full);
    this.controllers.delete(full);
    this.pendingSettlements++;
    try {
      // 报告审核：跑偏的子代理不该把结论**原样**塞进父级判断。
      // 只在 completed 时审：失败/取消的报告已经是"没做成"，审核没有意义。
      const review = status === "completed" ? await this.review(req, output) : null;
      const settled = {
        name: full,
        status,
        preset: preset.name,
        outputChars: output.length,
        active: this.running.size,
        // 结果预览：UI 在卡片里直接展示（完整过程去子代理会话里拉）
        outputPreview: output.slice(0, 1200),
        ...(review ? { review: review.ok ? "passed" : "flagged", reviewNote: review.issues } : {}),
      };
      parent.session.append("subagent/settled", settled);
      this.opts.emit("subagent/settled", settled);

      // 父级已经取消：不要再投递 —— 否则会替一个已取消的父级开新一轮
      if (parent.abortSignal?.aborted) {
        this.opts.emit("notice", { level: "warn", message: `父级已取消，子代理 ${full} 的结果不再投递` });
        return;
      }

      // 关键：结果以**一条 user 消息**回到父级，而不是 tool_result。
      // 超长报告先落盘再给"前 N 字符 + 路径"，不能让父级永远看不到结论的后半段。
      const delivery = this.deliverable(full, child.session.id, output);
      await parent.deliver(settleNotification(full, status, delivery, preset.name, review), "subagent-settled");
    } catch (err) {
      this.opts.emit("notice", {
        level: "error",
        message: `子代理 ${full} 的结果投递失败：${(err as Error).message}`,
      });
    } finally {
      this.pendingSettlements--;
      this.check();
    }
  }

  private check(): void {
    if (this.running.size > 0 || this.pendingSettlements > 0) return;
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private buildChild(args: {
    parent: Agent;
    full: string;
    depth: number;
    fork: boolean;
    preset: Preset;
    thoroughness: Thoroughness;
    signal?: AbortSignal;
    tools?: readonly string[];
    /** 父子代理实际生效的沙箱（已按"授予 ∩ 父级能力"求过交） */
    sandbox?: import("../core/sandbox.ts").SandboxConfig;
  }): Agent {
    const { parent, full, depth, fork, preset, thoroughness } = args;
    const meta: SessionMeta = {
      id: `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
      model: this.opts.model,
      cwd: parent.session.meta.cwd,
      createdAt: new Date().toISOString(),
      parent: parent.session.id,
      depth,
    };

    let session: Session;
    if (fork) {
      // fork：只继承父级**已完成的轮次**，不含进行中的这一轮
      const prefix = parent.session.log.slice(0, parent.forkPoint);
      // 父级不落盘（测试/临时会话）时，子代理也不落盘：
      // 否则跑一次测试就往生产 sessions/ 里塞一堆子会话（曾经塞了 1400+）
      session = Session.forkFrom(meta, prefix, parent.session.persisted);
      // fork 继承的是父级的系统提示词，预设的角色说明只能以消息形式补进去
      if (preset.guidance) {
        const hint: Message = { role: "user", content: [{ type: "text", text: preset.guidance }] };
        session.append("developer/message", { message: hint }, { op: "append" });
      }
    } else {
      // spawn：全新上下文，系统提示词由段位表装配（身份/环境/工具说明），
      // 再加 preset 的角色说明作为一段。注意 identity 段会按 depth 自动切成"子代理"版。
      session = Session.create(meta, parent.session.persisted);
    }

    const childEmit: Emit = (type, data) => this.opts.emit(type, { ...data, agent: full });

    const registry = this.opts.baseTools(session);
    // 角色档位的核心：收窄工具面
    if (preset.tools) registry.keepOnly(preset.tools);

    /**
     * 子代理的系统提示词段位：(工厂造一份新的) + preset 角色说明。
     *
     * fork 不传：它继承的是父级已完成的历史（含父级 system 消息）——
     * 重新装配会得到"子代理身份"，等于改写继承来的前缀、也打碎与父级的缓存共享。
     */
    const childSystemPrompt = fork
      ? undefined
      : (() => {
          const prompt = (this.opts.systemPrompt ?? defaultSystemPromptRegistry)();
          if (preset.guidance) prompt.add(staticSection("preset-guidance", SECTION_ORDERS.PRESET_GUIDANCE, preset.guidance));
          prompt.add(
            staticSection(
              // 注意：段位 id 不能叫 "delegation" —— 注册表里已有主级的 `delegation`
              // （`defaultSystemPromptRegistry`，order 同为 SECTION_ORDERS.DELEGATION）。
              // 重名会被 `SystemPromptRegistry.add()` fail-loud 抛异常（启动即崩）。
              // 主级那条按 depth 渲染，子代理这里只补"还能不能继续往下派"的一句。
              "delegation-depth",
              SECTION_ORDERS.DELEGATION,
              depth < this.depthLimitFor(parent)
                ? "- 你还可以继续委派子代理（但除非任务确实庞大，否则自己做更快）。"
                : "- 你已经到达委派深度上限，不要再调用 subagent，自己完成。",
            ),
          );
          return prompt;
        })();

    const child = new Agent({
      id: full,
      depth,
      parentId: parent.id,
      ...(childSystemPrompt ? { systemPrompt: childSystemPrompt } : {}),
      model: this.opts.model,
      maxTokens: this.opts.maxTokens,
      temperature: this.opts.temperature,
      session,
      llm: this.opts.llm,
      registry,
      runner: new ToolExecutor(registry, {
        maxParallelToolCalls: this.opts.maxParallelToolCalls,
        emit: childEmit,
      }),
      policy: this.opts.policy,
      approvals: this.opts.approvals,
      emit: childEmit,
      // 深度档位：quick / medium / thorough 直接换算成单轮步数预算
      maxStepsPerTurn: preset.steps[thoroughness],
      contextBudget: this.opts.contextBudget,
      compactThreshold: this.opts.compactThreshold,
      compactKeepLast: this.opts.compactKeepLast,
      pruneThreshold: this.opts.pruneThreshold,
      pruneHeadChars: this.opts.pruneHeadChars,
      pruneTailChars: this.opts.pruneTailChars,
      // 子代理有自己的循环和自己的预算，所以也有自己的一条重复链
      ...(this.opts.repeatThresholds ? { repeatThresholds: this.opts.repeatThresholds } : {}),
      ...(this.opts.repeatPreviewChars !== undefined ? { repeatPreviewChars: this.opts.repeatPreviewChars } : {}),
      ...(this.opts.retryPolicy ? { retryPolicy: this.opts.retryPolicy } : {}),
      ...(this.opts.runtimeContext !== undefined ? { runtimeContext: this.opts.runtimeContext } : {}),
      ...(this.opts.policyName ? { policyName: this.opts.policyName } : {}),
      // 沙箱是**能力边界**：不往下传就等于"配置写了 workspace-write，子代理全盘可写"
      ...(args.sandbox ?? this.opts.sandbox ? { sandbox: args.sandbox ?? this.opts.sandbox } : {}),
      ...(this.opts.planModeStrict !== undefined ? { planModeStrict: this.opts.planModeStrict } : {}),
      ...(args.signal ? { signal: args.signal } : {}),
    });

    // 只读预设连委派工具都不给：工具面越窄，选择质量越高
    if (!preset.tools) {
      registry.add(createSubagentTool(this, child, "subagent"));
      registry.add(createSubagentTool(this, child, "subagent_fork"));
    }

    // ── 动态收窄（父级按任务临时再收一刀）──
    // 必须落在 preset 允许的范围内：否则"收窄"就成了提权（只读角色拿到写工具）。
    if (args.tools && args.tools.length > 0) {
      const wanted = [...new Set(args.tools.map((t) => String(t).trim()).filter(Boolean))];
      if (preset.tools) {
        const allowed = new Set<string>(preset.tools);
        const outside = wanted.filter((t) => !allowed.has(t));
        if (outside.length > 0) {
          throw new Error(
            `工具收窄失败："${outside.join("、")}" 不在预设 "${preset.name}" 允许的范围（${preset.tools.join("、")}）内。`,
          );
        }
      }
      const available = new Set(registry.names());
      const unknown = wanted.filter((t) => !available.has(t));
      if (unknown.length > 0) {
        throw new Error(`工具收窄失败：不存在的工具 "${unknown.join("、")}"。可用：${registry.names().join("、")}`);
      }
      registry.keepOnly(wanted);
    }

    this.created.push(child);
    return child;
  }
}

// ─────────────────────── 工具 ───────────────────────

/**
 * 委派工具。两种上下文继承，措辞必须不同 ——
 * 否则模型会以为子代理记得本对话，或者重复粘贴并不存在的上下文。
 */
export function createSubagentTool(hub: SubagentHub, owner: Agent, kind: "subagent" | "subagent_fork"): Tool {
  const isFork = kind === "subagent_fork";
  return {
    name: kind,
    description: isFork
      ? "委派一个能看到父级**已完成对话**的子代理去处理一个自包含任务。它看不到当前进行中的这一轮。" +
        "会立刻返回子代理名字，不等待结果；子代理完成后会以一条消息通知你。"
      : "委派一个**全新上下文**的子代理去处理一个自包含、聚焦的任务。它看不到本对话的任何内容，" +
        "所以 prompt 必须完整自包含。会立刻返回子代理名字，不等待结果；完成后会以一条消息通知你。",
    risk: "read",
    // 立即返回，不阻塞 —— 天然可以和其他调用并发
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      // 显式严格：拼错的 preset/thoroughness 不能被静默忽略成默认档位
      additionalProperties: false,
      properties: {
        description: { type: "string", description: "3-5 个词的任务描述，用用户当前语言" },
        prompt: { type: "string", description: "完整、自包含的任务说明" },
        name: { type: "string", description: "可选名字：小写字母/数字/连字符，1-32 位，不能叫 lead" },
        preset: {
          type: "string",
          enum: PRESET_NAMES,
          description:
            "角色档位。explore = 只读检索（只有 read_file/list_dir/grep，适合大规模查代码）；" +
            "plan = 只读规划（调研后产出方案，不改代码）；general = 通用（全部工具，可修改文件）。默认 general。",
        },
        thoroughness: {
          type: "string",
          enum: ["quick", "medium", "thorough"],
          description: "深度档位，影响步数预算：quick 快而浅，medium 默认，thorough 更彻底。默认 medium。",
        },
        tools: {
          type: "array",
          items: { type: "string", description: "工具名" },
          description:
            "可选：只给这个子代理这些工具（在当前 preset 允许范围内再收窄）。" +
            "工具越少，选择质量越高；不确定就别传，默认给 preset 的全部工具。",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description:
            "**授予**子代理的写边界。默认 = 继承你当前的能力；传 read-only 可派一个只读子代理。" +
            "授予只会收窄不会放宽：你自己是 read-only 时，传什么都只得到 read-only。",
        },
      },
      required: ["description", "prompt"],
    },
    async run(input): Promise<ToolOutcome> {
      try {
        const name = hub.start({
          parent: owner,
          prompt: String(input.prompt ?? ""),
          description: String(input.description ?? ""),
          ...(input.name ? { name: String(input.name) } : {}),
          ...(input.preset ? { preset: String(input.preset) } : {}),
          ...(input.thoroughness ? { thoroughness: String(input.thoroughness) } : {}),
          ...(Array.isArray(input.tools) ? { tools: input.tools.map((t) => String(t)) } : {}),
          ...(typeof input.sandbox === "string" ? { sandbox: input.sandbox as import("../core/sandbox.ts").SandboxMode } : {}),
          // 取消贯通：父级按停，子代理跟着停
          ...(owner.abortSignal ? { signal: owner.abortSignal } : {}),
          fork: isFork,
        });
        return { content: `started subagent ${name}` };
      } catch (err) {
        return { content: `委派失败：${(err as Error).message}`, isError: true };
      }
    },
  };
}

// ─────────────────────── 审核 / 信号 / 通知 ───────────────────────

export interface SubagentReview {
  ok: boolean;
  issues: string;
}

/** 交给父级的那份报告：正文 + 是否截断 + 完整版落点。 */
export interface SubagentDelivery {
  body: string;
  totalChars: number;
  sessionId: string;
  truncated: boolean;
  spillPath?: string;
}

/**
 * 审核员的系统提示词。
 *
 * 三条判据对应三种真实事故：答非所问、没证据就说做完了、越权动了不该动的东西。
 * 要求输出 JSON 是为了程序能读；模型不听话时还有一层宽松解析（parseReview）。
 */
const REVIEW_SYSTEM =
  "你是子代理报告的审核员。给你一个任务和一份子代理报告，判断这份报告能不能**直接交给主代理使用**。\n" +
  "只看三件事：\n" +
  "1) 是否回答了任务要求（漏项、答非所问 = 不通过）；\n" +
  "2) 是否有未经验证的断言（声称「已完成/已修复/已通过测试」却没有任何证据 = 不通过）；\n" +
  "3) 是否越权（做了任务没要求、且不可逆的事 = 不通过）。\n" +
  '只输出一行 JSON：{"ok":true} 或 {"ok":false,"issues":"一句话说明问题"}。\n' +
  "不要复述报告，不要客套，不要给建议以外的内容。";

function parseReview(text: string): SubagentReview {
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const v = JSON.parse(m[0]) as { ok?: unknown; issues?: unknown };
      if (typeof v.ok === "boolean") {
        return { ok: v.ok, issues: typeof v.issues === "string" ? v.issues : "" };
      }
    } catch {
      /* 落到下面的宽松判断 */
    }
  }
  // 模型没按 JSON 来：只认明确的否定词，其余按"没审出问题"放行（宁可漏报，不可误拦）
  if (/未通过|不通过|不可信|未满足|答非所问/.test(text)) {
    return { ok: false, issues: text.trim().slice(0, 300) };
  }
  return { ok: true, issues: "" };
}

/** 组合多个中止信号（父级取消 / 调用方取消 / 单独中止）。 */
function composeSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const list = signals.filter((s): s is AbortSignal => s !== undefined);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  return AbortSignal.any(list);
}

function settleNotification(
  name: string,
  status: string,
  delivery: SubagentDelivery,
  preset: string,
  review?: SubagentReview | null,
): string {
  const verdict = review
    ? review.ok
      ? `审核：✅ 通过${review.issues ? `（${review.issues}）` : ""}\n`
      : `审核：⚠ **未通过** —— ${review.issues}\n` +
        `不要把这份报告当成事实：先自己核对关键结论，或补做缺失的部分。\n`
    : "";
  // 截断时必须说清"完整版在哪"——只给前半段会让父级永远看不到结论的后半段
  const more = delivery.truncated
    ? `\n（报告共 ${delivery.totalChars} 字符，上面只显示前 ${delivery.body.length} 字符）\n` +
      (delivery.spillPath
        ? `完整报告已落盘：${delivery.spillPath}（用 read_file 读）\n`
        : `完整报告落盘失败；\n`) +
      `也可以直接读子代理会话：session_read(sessionId="${delivery.sessionId}")\n`
    : "";
  return (
    `[子代理完成] ${name}（${preset}）状态：${status}\n` +
    verdict +
    `它的最终输出：\n---\n${delivery.body || "(无输出)"}\n---${more}\n` +
    `请基于这个结果继续。需要更多信息可以再委派，或自己调用工具。`
  );
}

/** 给运行中的子代理追加消息（steering）。 */
export function createSendMessageTool(hub: SubagentHub): Tool {
  return {
    name: "send_message",
    description:
      "给一个**正在运行**的子代理追加一条补充说明（它下一步就能看到，不会从头重来）。" +
      "子代理已结束或名字不存在时会失败；想停掉它请用 interrupt_agent。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "子代理名字（subagent 工具的返回值）" },
        message: { type: "string", description: "要追加的说明（一句话，别写成新任务）" },
      },
      required: ["name", "message"],
    },
    async run(input): Promise<ToolOutcome> {
      const r = hub.send(String(input.name ?? ""), String(input.message ?? ""));
      return { content: r.message, ...(r.ok ? {} : { isError: true }) };
    },
  };
}

/** 中止一个子代理（只停它，不停父级）。 */
export function createInterruptAgentTool(hub: SubagentHub): Tool {
  return {
    name: "interrupt_agent",
    description:
      "中止一个**正在运行**的子代理。它会以 aborted 收尾并把已有结果投递回来；" +
      "只停这一个，父级和其他子代理不受影响。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "子代理名字" },
        reason: { type: "string", description: "可选：中止原因（会作为它这一轮的取消理由）" },
      },
      required: ["name"],
    },
    async run(input): Promise<ToolOutcome> {
      const r = hub.interrupt(String(input.name ?? ""), input.reason ? String(input.reason) : undefined);
      return { content: r.message, ...(r.ok ? {} : { isError: true }) };
    },
  };
}

