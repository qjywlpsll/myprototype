/**
 * 员工运行时：雇佣 / 派活 / 唤醒 / 汇报 / 销毁。
 *
 * 核心语义（和子代理相反，误改会毁掉"长期员工"这个概念）：
 *   - 员工是**持久**的：独立会话落盘，重启后按需 rehydrate，不是用完即弃；
 *   - **空闲零成本**：没有定时唤醒，只有 staff_message / staff_hire(brief) 才开一轮；
 *   - **只有员工自己决定汇报**才给 leader 发消息（staff_report 工具），宿主不自动转发每轮结果；
 *   - 员工的会话与记忆都是独立作用域（见 assemble.ts 的 role/sessionIds 收窄）。
 *
 * 这个类不碰 HTTP，也不碰 SSE：事件统一走注入的 `emit`，由宿主决定怎么广播。
 */

import { Session } from "../core/session.ts";
import { SESSIONS_DIR } from "../core/paths.ts";
import { sessionLogPaths } from "../core/session-storage.ts";
import type { Agent } from "../core/loop.ts";
import type { Tool } from "../domain/index.ts";
import type { TaskDispatcher, TaskWorkerPool } from "../team/dispatcher.ts";
import type { TaskStore } from "../team/task-store.ts";
import type { TeamTask } from "../team/task-types.ts";
import { createTaskTools } from "../team/task-tools.ts";
import { createEmployeeAgent, createStaffHub, type StaffAssemblyDeps } from "./assemble.ts";
import { makeSlug, resolveEmployeeRole } from "./roles.ts";
import { findEmployee, readRegistry, staffDir, writeRegistry, updateEmployee } from "./store.ts";
import { createStaffTools, type StaffController } from "./tools.ts";
import type { Employee } from "./types.ts";

/** 会话 id 规则（与 server 的 SESSION_ID_RE 保持一致；汇报定向目标要校验）。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface StaffRuntimeOptions extends Omit<StaffAssemblyDeps, "report"> {  /** 员工上限（0 = 不限） */
  maxMembers: number;
  /** 回报正文上限（字符，0 = 不限） */
  reportMaxChars: number;
  /** 把一条消息交给 leader；targetSessionId 是员工 reportTo 指定的会话（缺省=当前活动会话） */
  deliverToLeader: (text: string, source: string, targetSessionId?: string) => boolean;
  sessionsDir?: string;
  /** 团队任务库（启用任务板时传；员工会拿到 task_* 工具） */
  taskStore?: TaskStore;
}

export class StaffRuntime implements StaffController {
  private readonly opts: StaffRuntimeOptions;
  private readonly agents = new Map<string, Agent>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly pendingReports: string[] = [];
  private readonly hub: ReturnType<typeof createStaffHub>;
  private readonly sessionsDir: string;
  /** 员工装配依赖：report 固定指向 this.report（员工只能通过 staff_report 工具汇报） */
  private readonly deps: StaffAssemblyDeps;
  /** 团队任务库（可选）：有它员工才会拿到 task_ack/task_fail 等工具 */
  private readonly taskStore?: TaskStore;
  /** 派发器（宿主在创建后注入）：员工轮次结束要通知它"是否有任务没交付" */
  private dispatcher?: TaskDispatcher;
  /** 给派发器用的员工池视图（TaskWorkerPool 实现） */
  private readonly pool: TaskWorkerPool;

  constructor(opts: StaffRuntimeOptions) {
    this.opts = opts;
    this.sessionsDir = opts.sessionsDir ?? SESSIONS_DIR;
    this.taskStore = opts.taskStore;
    this.deps = { ...opts, report: (employee, summary) => this.report(employee, summary) };
    // 员工往下派子代理用的 hub：员工=1 层，其子代理=2 层（hub 内部按 kind 判定）
    this.hub = createStaffHub(this.deps);
    this.pool = {
      list: () =>
        this.list().map((e) => ({ id: e.id, name: e.name, role: e.role, roleLabel: e.roleLabel, status: e.status })),
      isBusy: (id) => this.isBusy(id),
      wakeWithTask: (id, text, task) => this.wakeWithTask(id, text, task),
      interrupt: (id, reason) => this.interrupt(id, reason),
    };
  }

  /** 宿主在创建派发器之后注入（避免 StaffRuntime ↔ Dispatcher 构造期循环依赖）。 */
  setDispatcher(dispatcher: TaskDispatcher): void {
    this.dispatcher = dispatcher;
  }

  /** 派发器用的员工池。 */
  workerPool(): TaskWorkerPool {
    return this.pool;
  }

  /** 员工列表（status 做一次归一：上次进程留下 working 但本进程没在跑的 → offline）。 */
  list(): Employee[] {
    return readRegistry(this.sessionsDir).employees.map((e) => ({
      ...e,
      status: this.running.has(e.id) ? "working" : e.status === "working" ? "offline" : e.status,
    }));
  }

  status(nameOrId: string): Employee | undefined {
    const employee = findEmployee(readRegistry(this.sessionsDir), nameOrId);
    return employee ? this.list().find((e) => e.id === employee.id) : undefined;
  }

  /** leader 侧工具面（staff_* + 团队任务板 task_*）。 */
  leaderTools(): Tool[] {
    const tools = createStaffTools(this);
    if (this.taskStore) {
      tools.push(
        ...createTaskTools({
          store: this.taskStore,
          actor: { kind: "lead", id: "lead", name: "lead" },
          kick: () => this.dispatcher?.kick(),
          notify: (text) => this.queueLeaderNotice(text),
          emit: this.opts.emit,
        }),
      );
    }
    return tools;
  }

  /** 员工一轮是否在跑。 */
  isBusy(id: string): boolean {
    return this.running.has(id);
  }

  /** 派发器投递任务：把任务消息作为员工的一轮唤醒。 */
  wakeWithTask(employeeId: string, text: string, task: TeamTask): boolean {
    const employee = this.list().find((e) => e.id === employeeId);
    if (!employee) return false;
    if (this.running.has(employeeId)) return false;
    try {
      this.startRun(employee, text, task.id);
      return true;
    } catch (err) {
      this.opts.emit("staff/error", {
        name: employee.name,
        id: employee.id,
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** 中止员工当前一轮（任务停滞/被回收时由派发器调用）。 */
  interrupt(employeeId: string, reason: string): boolean {
    const controller = this.controllers.get(employeeId);
    if (!controller) return false;
    controller.abort(reason);
    return true;
  }

  /** 宿主级通知（任务完成/失败/死信）：leader 忙则即时投，闲则排队等下一轮 preload。 */
  queueLeaderNotice(text: string): void {
    const body = `[宿主通知] ${text}`;
    const delivered = this.opts.deliverToLeader(body, "dispatcher");
    if (!delivered) this.pendingReports.push(body);
    this.opts.emit("task/notice", { text: body, delivered });
  }

  /** 员工侧任务工具（只看/只动自己的任务）。 */
  private employeeTaskTools(employee: Employee): Tool[] {
    if (!this.taskStore) return [];
    return createTaskTools({
      store: this.taskStore,
      actor: { kind: "member", id: employee.id, name: employee.name },
      kick: () => this.dispatcher?.kick(),
      notify: (text) => this.queueLeaderNotice(text),
      emit: this.opts.emit,
    });
  }

  hire(input: { name: string; role: string; brief?: string }): { ok: true; employee: Employee } | { ok: false; error: string } {
    const name = input.name.trim();
    if (!name) return { ok: false, error: "员工名不能为空" };
    if (name.length > 48) return { ok: false, error: "员工名最长 48 个字符" };
    const registry = readRegistry(this.sessionsDir);
    if (registry.employees.some((e) => e.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `已经有叫「${name}」的员工了` };
    }
    if (this.opts.maxMembers > 0 && registry.employees.length >= this.opts.maxMembers) {
      return { ok: false, error: `员工人数已达上限 ${this.opts.maxMembers}` };
    }
    let role;
    try {
      role = resolveEmployeeRole(input.role);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const slug = makeSlug(name, registry.employees.map((e) => e.id));
    const session = Session.create({ model: this.opts.cfg.model, cwd: this.opts.cfg.cwd });
    const now = new Date().toISOString();
    const employee: Employee = {
      id: slug,
      name,
      role: role.role,
      roleLabel: role.label,
      sessionId: session.id,
      status: "idle",
      createdAt: now,
      lastActiveAt: now,
      ...(input.brief ? { brief: input.brief } : {}),
    };
    registry.employees.push(employee);
    writeRegistry(registry, this.sessionsDir);

    // 立刻装配一次：角色/工具/策略有问题要在雇佣时炸，而不是第一次派活时才发现。
    try {
      this.ensureAgent(employee, session);
    } catch (err) {
      // 回滚注册表（会话文件留着无害，可人工删）
      const rollback = readRegistry(this.sessionsDir);
      rollback.employees = rollback.employees.filter((e) => e.id !== slug);
      writeRegistry(rollback, this.sessionsDir);
      return { ok: false, error: `员工装配失败：${err instanceof Error ? err.message : String(err)}` };
    }
    this.emitChanged();
    if (input.brief) this.startRun(employee, input.brief);
    return { ok: true, employee };
  }

  send(nameOrId: string, text: string): { ok: boolean; message: string } {
    const employee = findEmployee(readRegistry(this.sessionsDir), nameOrId);
    if (!employee) return { ok: false, message: `没有叫「${nameOrId}」的员工。` };
    const body = text.trim();
    if (!body) return { ok: false, message: "消息不能为空。" };
    const agent = this.ensureAgent(employee);
    const current = this.running.get(employee.id);
    if (current) {
      // 正在跑：入队为 steer（下一步领取），不新开一轮、不打断当前工作。
      void agent.deliver(body, "staff-message");
      this.rememberTask(employee.id, body);
      return { ok: true, message: `员工「${employee.name}」正在忙，消息已排队，它会在下一步看到。` };
    }
    this.startRun(employee, body);
    return {
      ok: true,
      message: `已派给「${employee.name}」（${employee.roleLabel}）。它会用自己的独立会话执行；只有它决定汇报时才会回你。`,
    };
  }

  retire(nameOrId: string): { ok: boolean; message: string } {
    const employee = findEmployee(readRegistry(this.sessionsDir), nameOrId);
    if (!employee) return { ok: false, message: `没有叫「${nameOrId}」的员工。` };
    const controller = this.controllers.get(employee.id);
    if (controller) controller.abort("员工被 leader 销毁");
    this.agents.delete(employee.id);
    const registry = readRegistry(this.sessionsDir);
    registry.employees = registry.employees.filter((e) => e.id !== employee.id);
    writeRegistry(registry, this.sessionsDir);
    this.emitChanged();
    return {
      ok: true,
      message: `已销毁员工「${employee.name}」。它的会话日志仍保留：sessions/${employee.sessionId}.jsonl`,
    };
  }

  /**
   * 改员工的汇报对象。
   *
   * target:
   * - "" / "active" / "current"：清空，跟随当前活动主会话（新开会话会自动跟过去）；
   * - 具体 session id：固定投递；必须存在、且不能是员工自己的会话（防成环）。
   */
  rebind(
    nameOrId: string,
    target: string,
  ): { ok: true; employee: Employee } | { ok: false; error: string } {
    const employee = findEmployee(readRegistry(this.sessionsDir), nameOrId);
    if (!employee) return { ok: false, error: `没有叫「${nameOrId}」的员工。` };
    const value = (target ?? "").trim();
    if (!value || value === "active" || value === "current") {
      const updated = updateEmployee(employee.id, { reportTo: undefined }, this.sessionsDir);
      this.emitChanged();
      return updated
        ? { ok: true, employee: updated }
        : { ok: false, error: "更新注册表失败。" };
    }
    if (!SESSION_ID_RE.test(value)) return { ok: false, error: `会话 id 不合法："${value}"` };
    const registry = readRegistry(this.sessionsDir);
    if (registry.employees.some((e) => e.sessionId === value)) {
      return { ok: false, error: "不能把员工汇报对象指向员工自己的会话（会形成回环）。" };
    }
    if (sessionLogPaths(value, this.sessionsDir).length === 0) {
      return { ok: false, error: `会话不存在：${value}` };
    }
    const updated = updateEmployee(employee.id, { reportTo: value }, this.sessionsDir);
    this.emitChanged();
    return updated ? { ok: true, employee: updated } : { ok: false, error: "更新注册表失败。" };
  }

  /** 员工决定汇报时调用（staff_report 工具 → 这里）。 */
  report(employee: Employee, summary: string): void {
    const max = this.opts.reportMaxChars;
    const body = max > 0 && summary.length > max ? `${summary.slice(0, max)}\n（汇报过长已截断）` : summary;
    const text =
      `[员工汇报] ${employee.name}（${employee.roleLabel}）\n${body}\n` +
      `（员工会话：${employee.sessionId}，可在 Web 左侧点开看完整过程）`;
    // 汇报时重新读一次注册表：员工可能在跑的过程中被用户改绑了汇报对象。
    const fresh = findEmployee(readRegistry(this.sessionsDir), employee.id) ?? employee;
    const target = fresh.reportTo && fresh.reportTo !== "active" ? fresh.reportTo : undefined;
    const delivered = this.opts.deliverToLeader(text, `staff:${employee.id}`, target);
    if (!delivered) this.pendingReports.push(text);
    this.opts.emit("staff/report", {
      name: employee.name,
      id: employee.id,
      delivered,
      summary: body.slice(0, 500),
    });
    updateEmployee(employee.id, { lastActiveAt: new Date().toISOString() }, this.sessionsDir);
  }

  /** leader 下一轮开始前取走离线期间积压的员工汇报（宿主负责 preloadDelivery）。 */
  takePendingReports(): string[] {
    return this.pendingReports.splice(0, this.pendingReports.length);
  }

  /** 等所有在跑的员工轮次结束（CLI 收尾 / 测试用）。 */
  async idle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.allSettled([...this.running.values()]);
    }
  }

  // ─────────────────────── 内部 ───────────────────────

  private ensureAgent(employee: Employee, preloaded?: Session): Agent {
    const cached = this.agents.get(employee.id);
    if (cached) return cached;
    let session = preloaded;
    if (!session) {
      try {
        session = Session.load(employee.sessionId);
        // 上一次进程可能在轮次中途退出：继续写之前先补配对，否则下一次请求 400。
        session.repairInterruptedTail();
      } catch {
        // 会话文件丢了：重建一条并更新注册表（员工"长期"不能因为一个文件就消失）。
        session = Session.create({ model: this.opts.cfg.model, cwd: this.opts.cfg.cwd });
        updateEmployee(employee.id, { sessionId: session.id }, this.sessionsDir);
      }
    }
    const agent = createEmployeeAgent(session, employee, this.deps, this.hub, this.employeeTaskTools(employee));
    this.agents.set(employee.id, agent);
    return agent;
  }

  private startRun(employee: Employee, text: string, taskId?: string): void {
    const agent = this.ensureAgent(employee);
    const controller = new AbortController();
    this.controllers.set(employee.id, controller);
    agent.setSignal(controller.signal);
    this.rememberTask(employee.id, text, taskId);
    this.setStatus(employee.id, "working");
    const tokensBefore = agent.stats.usage.input + agent.stats.usage.output;
    // 任务预算不能只在轮次结束后结算：员工一轮可能跑几十步，等结束才发现已超 10 倍。
    // 这里每 500ms 看一次增量，超预算立即 abort，让 dispatcher 按"失败/回池"处理。
    const budgetTask = taskId ? this.taskStore?.get(taskId) : undefined;
    const remainingBudget =
      budgetTask?.tokenBudget !== undefined
        ? Math.max(0, budgetTask.tokenBudget - budgetTask.tokensUsed)
        : undefined;
    let budgetTimer: ReturnType<typeof setInterval> | undefined;
    if (remainingBudget !== undefined) {
      budgetTimer = setInterval(() => {
        const spent = agent.stats.usage.input + agent.stats.usage.output - tokensBefore;
        if (spent < remainingBudget) return;
        if (budgetTimer) clearInterval(budgetTimer);
        budgetTimer = undefined;
        this.opts.emit("staff/error", {
          name: employee.name,
          id: employee.id,
          message: `任务 ${taskId} token 预算已用完（本段 ${spent} / 剩余 ${remainingBudget}），已中止本段`,
        });
        controller.abort("任务 token 预算已用完");
      }, 500);
    }
    const task = (async () => {
      let finishedNormally = false;
      let failure: string | undefined;
      try {
        const reason = await agent.run(text, { source: taskId ? "task" : "staff" });
        finishedNormally = reason.kind === "completed";
        if (!finishedNormally) {
          failure = reason.kind === "aborted" ? `中止：${reason.reason ?? "unknown"}` : reason.kind;
        }
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        this.opts.emit("staff/error", {
          name: employee.name,
          id: employee.id,
          message: failure,
        });
      } finally {
        if (budgetTimer) {
          clearInterval(budgetTimer);
          budgetTimer = undefined;
        }
        const tokens = Math.max(0, agent.stats.usage.input + agent.stats.usage.output - tokensBefore);
        this.controllers.delete(employee.id);
        this.running.delete(employee.id);
        this.setStatus(employee.id, "idle");
        // **结算兜底**（见 settleOrphanTask 注释）：员工没调 ack/fail 就收轮时，
        // 用本轮最后的输出自动 ack —— 它确实干完了，只是忘了走结算动作。
        const autoSettled = taskId && finishedNormally ? this.settleOrphanTask(employee, taskId) : false;
        // 兜底之后再通知派发器：此时任务已不在 working，onWorkerEnd 不会判"未交付"。
        this.dispatcher?.onWorkerEnd(employee.id, {
          ...(taskId ? { taskId } : {}),
          tokens,
          autoSettled,
          ...(failure ? { failure } : {}),
        });
      }
    })();
    this.running.set(employee.id, task);
  }

  /**
   * 结算兜底：员工这一轮结束时任务还挂在它名下（没 ack/fail），用最后输出自动 ack。
   *
   * 为什么需要它：实测三名员工的真实任务全部死在同一处 —— 日志显示 run_shell 成功、
   * 数据拿到了，但模型直接收轮，没调 task_ack。宿主按"未交付"重派 3 次后进死信；
   * 每次重派又从头做一遍，白烧 token。
   *
   * 判据是**事实**而不是模型的自述：
   *   - 任务还在 working/claimed 且属于这名员工 → 说明没结算；
   *   - 这一轮有可交付的文本输出 → 它确实产出了东西。
   * 两者同时成立，就按"部分交付"ack（summary 写明是宿主代为结算）。
   *
   * 不兜底的情形：
   *   - 这一轮被 abort（用户/预算/停滞）→ 让派发器按失败处理，别把半截工作当成果；
   *   - 没有任何输出 → 同样是失败，不是交付。
   *
   * @returns 是否由宿主代为结算
   */
  private settleOrphanTask(employee: Employee, taskId: string): boolean {
    if (!this.taskStore) return false;
    const task = this.taskStore.get(taskId);
    if (!task || !["working", "claimed"].includes(task.status)) return false;
    if (!task.lease) return false;

    const output = (this.agents.get(employee.id)?.lastAssistantText() ?? "").trim();
    if (!output) return false;
    // 只要不是正常收轮（abort / error），就不替它结算 —— 让派发器按失败处理。
    // 判据在调用方（finishedNormally），这里只做二次保险：最后文本太短也视为没产出。
    if (output.length < 2) return false;
    // abort 的信号会在 agent 上留着 reason；这里没有直接读取的入口，
    // 用"这一轮是否正常完成"作为代理判据：agent.run 返回 aborted 时，最后文本通常是空的或半截。
    const summary =
      output.length > 800 ? `${output.slice(0, 800)}…` : output;
    const result = this.taskStore.ack(
      taskId,
      task.lease.token,
      employee.id,
      `【宿主自动结算】员工未显式调用 task_ack，本轮结束时自动登记其输出：\n${summary}`,
    );
    if (!result.ok) return false;
    this.opts.emit("task/auto-acked", { task: result.task, employee: employee.id });
    this.queueLeaderNotice(
      `[自动结算] ${employee.name} 没有调 task_ack，宿主已按其本轮输出代为登记任务 ${result.task.title}（${taskId}）` +
        `${result.task.status === "review" ? "，进入验收" : ""}。`,
    );
    return true;
  }

  private rememberTask(id: string, text: string, taskId?: string): void {
    const firstLine = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
    updateEmployee(
      id,
      {
        currentTask: firstLine.slice(0, 120) || undefined,
        ...(taskId ? { currentTaskId: taskId } : {}),
      },
      this.sessionsDir,
    );
    this.emitChanged();
  }

  private setStatus(id: string, status: Employee["status"]): void {
    updateEmployee(id, { status }, this.sessionsDir);
    this.emitChanged();
  }

  private emitChanged(): void {
    this.opts.emit("staff/changed", { employees: this.list() });
  }
}

/** 员工目录（UI/测试用）。 */
export function staffStorageDir(dir: string = SESSIONS_DIR): string {
  return staffDir(dir);
}
