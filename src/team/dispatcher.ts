/**
 * 派发器（Host 级）：把"任务"从任务板投递给空闲员工，并负责租约/重试/回收。
 *
 * 这是分层后的"执行调度层"——**leader 不再负责派发**，只负责创建任务、验收、综合。
 * 设计取自 2025–2026 主流实现（见 docs/06）：
 *   - Magentic：账本/上限/避免无限转；
 *   - Claude Code Agent Teams + DSH Team：共享任务板 + 认领 + 邮箱唤醒；
 *   - Temporal/Inngest：持久状态 + 租约/重试/事件唤醒（我们不引入引擎，用文件实现）。
 *
 * 关键规则（每一条都是踩过坑的主流结论）：
 *   1. **只在员工空闲时投递**；运行中不抢投（避免 steer 打断）；
 *   2. claim 是 CAS；一个任务同时只有一个赢家；
 *   3. 租约超时/进程崩溃 → attempts+1 回 pending；超上限 → dead；
 *   4. 员工一轮结束但没 task_ack/task_fail → 宿主判定"未交付"，重新派发；
 *   5. 依赖未完成不派；完成一个任务立刻解锁下游（不用等 tick）。
 */

import type { Emit } from "../domain/index.ts";
import type { TaskStore } from "./task-store.ts";
import type { TeamTask } from "./task-types.ts";

export interface DispatcherWorker {
  id: string;
  name: string;
  role: string;
  roleLabel: string;
  status: string;
}

/** 员工池：StaffRuntime 实现；测试可注入假实现。 */
export interface TaskWorkerPool {
  list(): DispatcherWorker[];
  isBusy(id: string): boolean;
  /** 把任务消息投给员工；返回 false = 没投出去（调用方负责回滚/重试）。 */
  wakeWithTask(employeeId: string, text: string, task: TeamTask): boolean;
  /** 可选：中断员工当前一轮（任务停滞被回收时用） */
  interrupt?: (employeeId: string, reason: string) => boolean;
}

export interface DispatcherOptions {
  store: TaskStore;
  workers: TaskWorkerPool;
  emit?: Emit;
  /** 任务完成/失败/死信时通知 leader（由宿主注入；leader 空闲时排队） */
  notifyLeader?: (text: string) => void;
  leaseMs?: number;
  /** 兜底对账间隔：只做文件级对账，不产生模型调用 */
  tickMs?: number;
  /** 员工在跑但长时间没有进度注记 = 停滞；默认为租约的 1.5 倍 */
  stallMs?: number;
  clock?: () => Date;
  log?: (line: string) => void;
}

export class TaskDispatcher {
  private readonly store: TaskStore;
  private readonly workers: TaskWorkerPool;
  private readonly emit?: Emit;
  private readonly notifyLeader?: (text: string) => void;
  private readonly leaseMs: number;
  private readonly tickMs: number;
  private readonly stallMs: number;
  private readonly clock: () => Date;
  private readonly log: (line: string) => void;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  /** 已经告警过的写域冲突（避免每个 tick 刷一遍） */
  private readonly warnedScopes = new Set<string>();
  /**
   * 因**异常结束**（中止 / 出错）被回池的任务 → 可再次派发的最早时刻。
   *
   * 为什么需要它：`kick()` 由 tick 定时器反复调用。只挡住"本次回调里的立刻重派"不够——
   * 下一个 tick 又会把同一个任务派回那个刚被中止的员工，于是陷入
   * "中止 → 回池 → 立刻重派 → 再中止" 的死循环（实测 3 次重派全挤在同一阶段）。
   * 冷却给人工/上游留出叫停和排查的窗口，也让"员工其实没能力完成这个任务"快速暴露成 dead。
   */
  private readonly retryNotBefore = new Map<string, number>();

  constructor(opts: DispatcherOptions) {
    this.store = opts.store;
    this.workers = opts.workers;
    this.emit = opts.emit;
    this.notifyLeader = opts.notifyLeader;
    this.leaseMs = opts.leaseMs ?? 15 * 60_000;
    this.tickMs = opts.tickMs ?? 60_000;
    this.stallMs = opts.stallMs ?? Math.round(this.leaseMs * 1.5);
    this.clock = opts.clock ?? (() => new Date());
    this.log = opts.log ?? (() => {});
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.kick(), this.tickMs);
    // 不阻塞启动：第一次对账异步跑
    setImmediate(() => this.kick());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 事件驱动入口：任何任务/员工状态变化后调用（幂等，内部有单飞保护）。 */
  kick(): void {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.reconcile();
    } catch (err) {
      this.log(`[dispatcher] 对账失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.ticking = false;
    }
  }

  /** 员工一轮结束（StaffRuntime 回调）：记账 + 未 ack 的任务判"未交付"重派 + 预算检查。 */
  onWorkerEnd(employeeId: string, info: { taskId?: string; tokens?: number; autoSettled?: boolean; failure?: string } = {}): void {
    // 0) 宿主已代为结算（员工忘调 ack，但轮次正常完成）：这条不算未交付，也不再回池。
    //    记账照常做（成本审计），但跳过第 2 步的失败判定。
    const skipUndelivered = info.autoSettled === true;
    // 1) token 记账（完成/review 的任务也要记，用于成本审计）
    let used: TeamTask | undefined;
    if (info.taskId) {
      used = this.store.addUsage(info.taskId, info.tokens ?? 0, "dispatcher");
    }
    if (used?.tokenBudget !== undefined && used.tokensUsed > used.tokenBudget) {
      const over = `任务 ${used.id} 已用 ${used.tokensUsed} tokens，超出预算 ${used.tokenBudget}`;
      if (["working", "claimed"].includes(used.status) && used.lease) {
        const result = this.store.fail(used.id, used.lease.token, "dispatcher", `${over}，宿主回收`, false);
        if (result.ok) {
          this.emit?.("task/budget-exceeded", { task: result.task });
          this.notifyLeader?.(`[超出预算] ${used.title}（${used.id}）：${over}，已停止重派，请人工决定。`);
        }
      } else {
        this.notifyLeader?.(`[超出预算] ${used.title}（${used.id}）：${over}（当前状态 ${used.status}）。`);
      }
    }

    // 2) 这一轮结束但任务还没 ack → 判"未交付"，回池重派
    //
    // `info.failure` 为真 = 这一轮是**被中止/出错**结束的（用户停止、预算耗尽、模型挂住）：
    //   - 记一次失败（attempts+1，超过上限自然进 dead）；
    //   - 但**不要在同一次回调里立刻 kick 重派** —— 否则员工刚停、任务就重新派回去，
    //     又挂一次（实测：中止后立刻 claimed，第二轮继续挂住，看起来像"死循环"）。
    //     回池之后交给下一次 reconcile（tick 或别人 kick）来派，留出人工叫停的窗口。
    const working = skipUndelivered ? [] : this.store.list({ status: ["working", "claimed"], owner: employeeId });
    let heldForManualReconcile = false;
    for (const task of working) {
      if (!task.lease) continue;
      const result = this.store.fail(
        task.id,
        task.lease.token,
        "dispatcher",
        info.failure
          ? `员工 ${employeeId} 这一轮被中止/出错结束（${info.failure}），任务未交付`
          : `员工 ${employeeId} 结束了一轮，但没有调用 task_ack / task_fail（宿主按未交付处理）`,
        true,
      );
      if (result.ok) {
        this.emit?.("task/worker-ended", { task: result.task });
        this.notifyLeader?.(
          `[任务未交付] ${task.title}（${task.id}）：员工 ${task.ownerName ?? employeeId} ` +
            `${info.failure ? `这一轮被中止（${info.failure}）` : "结束了一轮但没有 ack"}；` +
            `已重新排回待派发（第 ${result.task.attempts}/${result.task.maxAttempts} 次）。`,
        );
        if (info.failure && result.task.status !== "dead") {
          heldForManualReconcile = true;
          // 回池后至少等一个 lease 时长再重派，避免"立刻又派回去、再次中止"的死循环。
          this.retryNotBefore.set(result.task.id, this.clock().getTime() + this.leaseMs);
        }
      }
    }
    // 中止路径不立刻重派（见上）；正常"忘 ack"路径照旧立即回池。
    if (!heldForManualReconcile) this.kick();
  }

  // ─────────────────────── 核心对账 ───────────────────────

  private reconcile(): void {
    // 1) 先给"员工仍在跑"的长任务续租：**必须在过期回收之前**，
    //    否则长任务会在员工还在干活时被误判为超时回收，导致重复执行。
    const pool = new Map(this.workers.list().map((w) => [w.id, w]));
    for (const task of this.store.list({ status: ["working", "claimed"] })) {
      if (!task.owner || !task.lease) continue;
      if (!this.workers.isBusy(task.owner)) continue;
      const idleMs = this.clock().getTime() - latestProgressAt(task).getTime();
      if (idleMs > this.stallMs) {
        // 停滞：员工在跑但太久没有进度 → 回收并中断，避免无限占着任务（Magentic 的 stall 思路）
        const result = this.store.fail(
          task.id,
          task.lease.token,
          "dispatcher",
          `任务停滞：${Math.round(idleMs / 60_000)} 分钟没有进度注记（员工 ${task.ownerName ?? task.owner}）`,
          true,
        );
        if (result.ok) {
          this.workers.interrupt?.(task.owner, "任务停滞被宿主回收");
          this.emit?.("task/stalled", { task: result.task });
          this.notifyLeader?.(
            `[任务停滞] ${task.title}（${task.id}）：${Math.round(idleMs / 60_000)} 分钟没有进度，已回收重派。`,
          );
        }
        continue;
      }
      this.store.renewLease(task.id, task.lease.token, this.leaseMs);
    }

    // 2) 回收过期租约（执行者已不在跑，租约到期 → attempts+1 回 pending 或 dead）
    const expired = this.store.requeueExpired(this.clock());
    for (const task of expired) {
      if (task.status === "dead") {
        this.notifyLeader?.(`[任务死信] ${task.title}（${task.id}）：${task.lastError ?? "租约超时"}，请人工处理。`);
      }
    }

    // 3) 执行者不在线（进程重启/员工被删）→ 立刻回池，不等租约
    for (const task of this.store.list({ status: ["working", "claimed"] })) {
      if (!task.owner) continue;
      if (pool.has(task.owner)) continue;
      if (!task.lease) continue;
      const result = this.store.fail(task.id, task.lease.token, "dispatcher", `执行者 ${task.ownerName ?? task.owner} 不在线`, true);
      if (result.ok) {
        this.emit?.("task/requeued", { task: result.task });
        if (result.task.status === "dead") {
          this.notifyLeader?.(`[任务死信] ${result.task.title}（${result.task.id}）：执行者不在线且重试次数用尽，请人工处理。`);
        }
      }
    }

    // 4) 派发：按优先级把 ready 任务分给空闲员工
    const busy = new Set<string>();
    const activeScopes: Array<{ id: string; scopes: string[] }> = [];
    for (const task of this.store.list({ status: ["working", "claimed"] })) {
      if (task.owner) busy.add(task.owner);
      if (task.writeScopes.length > 0) activeScopes.push({ id: task.id, scopes: task.writeScopes });
    }
    for (const task of this.store.readyPending()) {
      // 异常结束后的冷却：还没到点就跳过（下一 tick 再看），避免立刻重派又挂
      const notBefore = this.retryNotBefore.get(task.id);
      if (notBefore !== undefined) {
        if (this.clock().getTime() < notBefore) continue;
        this.retryNotBefore.delete(task.id);
      }
      // 写域冲突：两个任务要改同一片文件时不并发派发（Claude Code 的"避免同文件并行"）
      const conflict = task.writeScopes.length > 0
        ? activeScopes.find((other) => other.id !== task.id && scopesOverlap(other.scopes, task.writeScopes))
        : undefined;
      if (conflict) {
        const key = `${task.id}:${conflict.id}`;
        if (!this.warnedScopes.has(key)) {
          this.warnedScopes.add(key);
          this.emit?.("task/scope-warning", { task, conflictWith: conflict.id });
          this.notifyLeader?.(
            `[写域冲突] ${task.title}（${task.id}）与 ${conflict.id} 的写域重叠，已串行等待，等前一个结束再派。`,
          );
        }
        continue;
      }
      const worker = this.pickWorker(task, busy, pool);
      if (!worker) continue;
      busy.add(worker.id);
      const claimed = this.store.claim(task.id, worker.id, worker.name, this.leaseMs);
      if (!claimed.ok) continue;
      const text = buildDispatchMessage(claimed.task);
      const woke = this.workers.wakeWithTask(worker.id, text, claimed.task);
      if (!woke) {
        // 投递失败：把任务放回池子（attempts 已经 +1，上限会兜底）
        this.store.fail(
          claimed.task.id,
          claimed.task.lease?.token ?? "",
          "dispatcher",
          `唤醒员工 ${worker.name} 失败`,
          true,
        );
        continue;
      }
      this.emit?.("task/dispatched", { task: claimed.task, worker: { id: worker.id, name: worker.name } });
      if (claimed.task.writeScopes.length > 0) {
        activeScopes.push({ id: claimed.task.id, scopes: claimed.task.writeScopes });
      }
      this.log(`[dispatcher] 派发 ${claimed.task.id} → ${worker.name}（第 ${claimed.task.attempts}/${claimed.task.maxAttempts} 次）`);
    }
  }

  private pickWorker(
    task: TeamTask,
    busy: Set<string>,
    pool: Map<string, DispatcherWorker>,
  ): DispatcherWorker | undefined {
    const idle = [...pool.values()].filter((w) => !busy.has(w.id) && !this.workers.isBusy(w.id));
    if (task.assignee) {
      const exact = idle.find((w) => w.id === task.assignee || w.name === task.assignee);
      if (exact) return exact;
      return undefined; // 指定了人但不在/在忙：等它，不随便换人（换人由 leader 明确 reassign）
    }
    if (idle.length === 0) return undefined;
    const byRole = task.role ? idle.filter((w) => w.role === task.role) : [];
    const candidates = byRole.length > 0 ? byRole : idle;
    const byTag = task.tags.length > 0 ? candidates.filter((w) => task.tags.includes(w.role) || w.role === task.role) : [];
    const chosen = (byTag.length > 0 ? byTag : candidates)[0];
    return chosen;
  }
}

/** 派发消息：任务书 + 验收标准 + 令牌 + 结束动作。 */
function buildDispatchMessage(task: TeamTask): string {
  const deps = task.dependencies.length > 0 ? task.dependencies.join("、") : "无";
  const scopes = task.writeScopes.length > 0 ? task.writeScopes.join("、") : "只读（不要改任何文件）";
  const acceptance = task.acceptance.map((a, i) => `  ${i + 1}. ${a}`).join("\n");
  const retryNote =
    task.attempts > 1
      ? `\n【这是第 ${task.attempts}/${task.maxAttempts} 次派发】${task.lastError ? `上次失败原因：${task.lastError}` : ""}\n` +
        `恢复提醒：先检查工作区/外部状态，不要重复已经完成过的外部动作（发消息、提交、部署）。`
      : "";
  return `[宿主派发 · 任务 ${task.id} · 第 ${task.attempts}/${task.maxAttempts} 次]
这是团队任务板派给你的任务，不是 leader 的即时聊天。你有自己的独立会话，完成后要显式结束动作。${retryNote}

【任务】${task.title}
【目标与输入】
${task.description}

【验收标准】
${acceptance}

【边界】
- 可写范围：${scopes}
- 依赖任务：${deps}（都已完成才会派给你）
- 不要扩大范围；需要 leader 决策的事写进结论。
${task.verify ? "- 验收方式：完成后进入 review，由 leader 逐条对照验收标准验收（不是你自己说完成就算）。\n" : ""}${
    task.tokenBudget !== undefined ? `- 预算：约 ${task.tokenBudget} tokens 内完成；超出会被宿主停止并转人工。\n` : ""
  }
【令牌】task_id=${task.id} token=${task.lease?.token ?? ""}

【结束动作（必须）】
- 完成 → 调 task_ack(task_id="${task.id}", token="${task.lease?.token ?? ""}", summary="一句话结论+证据")
- 做不了 → 调 task_fail(task_id="${task.id}", token="${task.lease?.token ?? ""}", reason="...", retryable=true/false)
- 不要不调用就结束：宿主会判定"未交付"，把任务重新派发（次数会计入上限）。`;
}

/** 任务最近一次"有进展"的时间：进度注记优先，其次派发时刻。 */
function latestProgressAt(task: TeamTask): Date {
  let latest = task.lease ? new Date(task.lease.claimedAt).getTime() : new Date(task.createdAt).getTime();
  for (const p of task.progress) {
    const at = new Date(p.at).getTime();
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  return new Date(latest);
}

/** 写域前缀是否重叠（a/b 相同、或一个是另一个的父目录）。 */
function normalizeScope(scope: string): string {
  return scope.replace(/\\/g, "/").replace(/\/+$/, "").trim();
}

function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const left of a) {
    const x = normalizeScope(left);
    if (!x) continue;
    for (const right of b) {
      const y = normalizeScope(right);
      if (!y) continue;
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return true;
    }
  }
  return false;
}
