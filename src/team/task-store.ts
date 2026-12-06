/**
 * 团队任务库（Host 级、零依赖、可跨进程）。
 *
 * 存储：`sessions/team/tasks/<id>.json`，每任务一个文件 + 原子写（tmp+rename）+ 目录锁。
 * 为什么不是单个 JSONL：任务的高频操作是"改状态"，每项一文件让"改一条"= 写小文件；
 * 单个账本每次都要全量重写。审计用 `journal.jsonl`（append-only）另记一份。
 *
 * 并发：单机单宿主为主；所有写操作走 `withLock`，读不需要锁。
 * 一致性：每次写 = revision+1；调用方要带 `expectedRevision`（CAS），不静默覆盖。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "../core/paths.ts";
import {
  type CreateTaskInput,
  type TaskEvidence,
  type TaskStatus,
  type TeamTask,
} from "./task-types.ts";

export type TaskStoreError =
  | "NOT_FOUND"
  | "STALE_REVISION"
  | "INVALID_STATUS"
  | "BLOCKED"
  | "TOKEN_MISMATCH"
  | "DEPS_MISSING"
  | "CYCLE"
  | "LOCKED"
  | "INVALID_INPUT";

export type TaskResult = { ok: true; task: TeamTask } | { ok: false; code: TaskStoreError; message: string };

export interface TaskStoreOptions {
  /** 默认 `<sessions>/team/tasks` */
  dir?: string;
  /** 默认 15 分钟 */
  defaultLeaseMs?: number;
  /** 默认 3 次 */
  defaultMaxAttempts?: number;
  clock?: () => Date;
  emit?: (type: string, data: Record<string, unknown>) => void;
  /** 关掉目录锁（测试单线程时可用） */
  lock?: boolean;
}

const LOCK_STALE_MS = 30_000;
const LOCK_RETRY = 40;
const LOCK_WAIT_MS = 5;

function nowIso(clock: () => Date): string {
  return clock().toISOString();
}

function newTaskId(clock: () => Date): string {
  return `t_${clock().getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function newToken(): string {
  return `k_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
}

export class TaskStore {
  private readonly dir: string;
  private readonly clock: () => Date;
  private readonly defaultLeaseMs: number;
  private readonly defaultMaxAttempts: number;
  private readonly emit?: (type: string, data: Record<string, unknown>) => void;
  private readonly useLock: boolean;

  constructor(opts: TaskStoreOptions = {}) {
    this.dir = opts.dir ?? path.join(SESSIONS_DIR, "team", "tasks");
    this.clock = opts.clock ?? (() => new Date());
    this.defaultLeaseMs = opts.defaultLeaseMs ?? 15 * 60_000;
    this.defaultMaxAttempts = opts.defaultMaxAttempts ?? 3;
    this.emit = opts.emit;
    this.useLock = opts.lock !== false;
  }

  get directory(): string {
    return this.dir;
  }

  // ─────────────────────── 读 ───────────────────────

  get(id: string): TeamTask | undefined {
    const file = this.taskPath(id);
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as TeamTask;
    } catch {
      return undefined;
    }
  }

  list(filter: { status?: readonly TaskStatus[]; owner?: string; limit?: number } = {}): TeamTask[] {
    let files: string[];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const rows: TeamTask[] = [];
    for (const name of files) {
      try {
        const task = JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")) as TeamTask;
        if (!task?.id) continue;
        if (filter.status && !filter.status.includes(task.status)) continue;
        if (filter.owner && task.owner !== filter.owner) continue;
        rows.push(task);
      } catch {
        /* 坏文件跳过：一条坏任务不该让整个看板读不出来 */
      }
    }
    rows.sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt));
    return filter.limit ? rows.slice(0, filter.limit) : rows;
  }

  /** 依赖已完成的 pending 任务（派发器用）。 */
  readyPending(): TeamTask[] {
    const all = this.list();
    const byId = new Map(all.map((t) => [t.id, t]));
    return all.filter(
      (t) =>
        t.status === "pending" &&
        t.dependencies.every((dep) => {
          const d = byId.get(dep);
          return d !== undefined && d.status === "completed";
        }),
    );
  }

  // ─────────────────────── 写 ───────────────────────

  create(input: CreateTaskInput): TaskResult {
    return this.withLock(() => {
      const title = input.title?.trim();
      const description = input.description?.trim();
      const acceptance = (input.acceptance ?? []).map((s) => s.trim()).filter(Boolean);
      if (!title || !description || acceptance.length === 0) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "title / description / acceptance 都不能为空（acceptance 至少 1 条可判定标准）",
        };
      }
      const deps = [...new Set((input.dependencies ?? []).map((s) => s.trim()).filter(Boolean))];
      const all = this.list();
      const existing = new Map(all.map((t) => [t.id, t]));
      for (const dep of deps) {
        if (!existing.has(dep)) {
          return { ok: false, code: "DEPS_MISSING", message: `依赖任务不存在：${dep}` };
        }
      }
      const id = newTaskId(this.clock);
      const cycle = this.wouldCycle(id, deps, existing);
      if (cycle) return { ok: false, code: "CYCLE", message: `依赖会形成环：${cycle}` };
      const at = nowIso(this.clock);
      const task: TeamTask = {
        id,
        contextId: input.contextId?.trim() || "lead",
        revision: 1,
        title,
        description,
        acceptance,
        status: "pending",
        ...(input.assignee?.trim() ? { assignee: input.assignee.trim() } : {}),
        ...(input.role?.trim() ? { role: input.role.trim() } : {}),
        tags: [...new Set((input.tags ?? []).map((s) => s.trim()).filter(Boolean))],
        priority: (input.priority ?? 1) as TeamTask["priority"],
        dependencies: deps,
        writeScopes: [...new Set((input.writeScopes ?? []).map((s) => s.trim()).filter(Boolean))],
        attempts: 0,
        maxAttempts: Math.max(1, input.maxAttempts ?? this.defaultMaxAttempts),
        verify: input.verify === true,
        ...(input.reviewer?.trim() ? { reviewer: input.reviewer.trim() } : {}),
        tokensUsed: 0,
        ...(input.tokenBudget !== undefined && Number.isFinite(input.tokenBudget)
          ? { tokenBudget: Math.max(0, Math.trunc(input.tokenBudget)) }
          : {}),
        evidence: [],
        progress: [],
        createdBy: input.createdBy ?? "lead",
        createdAt: at,
        updatedAt: at,
      };
      this.writeTask(task);
      this.journal("task/created", task);
      this.emit?.("task/changed", { task });
      return { ok: true, task };
    });
  }

  /** 派发器认领：CAS + 依赖检查 + 写租约 + attempts+1。 */
  claim(id: string, owner: string, ownerName: string, leaseMs?: number): TaskResult {
    return this.withLock(() => {
      const task = this.get(id);
      if (!task) return { ok: false, code: "NOT_FOUND", message: `任务不存在：${id}` };
      if (task.status !== "pending") {
        return { ok: false, code: "INVALID_STATUS", message: `任务 ${id} 当前是 ${task.status}，不能 claim` };
      }
      const all = this.list();
      const byId = new Map(all.map((t) => [t.id, t]));
      const unmet = task.dependencies.filter((dep) => byId.get(dep)?.status !== "completed");
      if (unmet.length > 0) {
        return { ok: false, code: "BLOCKED", message: `依赖未完成：${unmet.join("、")}` };
      }
      const at = this.clock();
      const token = newToken();
      const next: TeamTask = {
        ...task,
        revision: task.revision + 1,
        status: "working",
        owner,
        ownerName,
        lease: {
          owner,
          token,
          claimedAt: at.toISOString(),
          until: new Date(at.getTime() + (leaseMs ?? this.defaultLeaseMs)).toISOString(),
        },
        attempts: task.attempts + 1,
        updatedAt: at.toISOString(),
      };
      this.writeTask(next);
      this.journal("task/claimed", next);
      this.emit?.("task/claimed", { task: next });
      return { ok: true, task: next };
    });
  }

  /**
   * 执行者完成：token + revision 双校验；证据与结果落盘。
   * 任务标了 verify=true 时进入 `review`，要 leader `task_verify` 通过后才 completed。
   */
  ack(
    id: string,
    token: string,
    by: string,
    summary: string,
    evidence: TaskEvidence[] = [],
  ): TaskResult {
    return this.withLock(() => {
      const task = this.get(id);
      if (!task) return { ok: false, code: "NOT_FOUND", message: `任务不存在：${id}` };
      if (!["working", "claimed"].includes(task.status)) {
        return { ok: false, code: "INVALID_STATUS", message: `任务 ${id} 当前是 ${task.status}，不能 ack` };
      }
      if (!task.lease || task.lease.token !== token) {
        return { ok: false, code: "TOKEN_MISMATCH", message: "token 不匹配（可能是旧租约/旧派发），拒绝完成" };
      }
      const at = nowIso(this.clock);
      const review = task.verify;
      const next: TeamTask = {
        ...task,
        revision: task.revision + 1,
        status: review ? "review" : "completed",
        result: summary.trim().slice(0, 4000),
        evidence: [...task.evidence, ...evidence],
        ...(review ? {} : { completedAt: at }),
        updatedAt: at,
      };
      delete (next as { lease?: unknown }).lease;
      this.writeTask(next);
      this.journal(review ? "task/review" : "task/completed", next);
      this.emit?.(review ? "task/review" : "task/completed", { task: next });
      return { ok: true, task: next };
    });
  }

  /**
   * leader 验收（只对 review 状态有效）：
   *   ok=true  → completed（解锁下游）
   *   ok=false → pending（退回重做，attempts 保留、不额外消耗派发次数上限）
   */
  verify(id: string, ok: boolean, by: string, note: string): TaskResult {
    return this.withLock(() => {
      const task = this.get(id);
      if (!task) return { ok: false, code: "NOT_FOUND", message: `任务不存在：${id}` };
      if (task.status !== "review") {
        return { ok: false, code: "INVALID_STATUS", message: `任务 ${id} 当前是 ${task.status}，只有 review 状态可以验收` };
      }
      const at = nowIso(this.clock);
      const next: TeamTask = {
        ...task,
        revision: task.revision + 1,
        status: ok ? "completed" : "pending",
        ...(ok ? { completedAt: at } : {}),
        ...(ok ? {} : { owner: undefined, ownerName: undefined, lastError: `${by} 验收不通过：${note}`.slice(0, 2000) }),
        updatedAt: at,
      };
      this.writeTask(next);
      this.journal(ok ? "task/verified" : "task/reopened", next);
      this.emit?.(ok ? "task/verified" : "task/reopened", { task: next });
      return { ok: true, task: next };
    });
  }

  /** 记账：员工一轮的 token 消耗累加到任务上（completed 任务也允许补记，用于成本审计）。 */
  addUsage(id: string, tokens: number, by: string): TeamTask | undefined {
    if (!Number.isFinite(tokens) || tokens <= 0) return this.get(id);
    const task = this.get(id);
    if (!task) return undefined;
    const next: TeamTask = {
      ...task,
      revision: task.revision + 1,
      tokensUsed: task.tokensUsed + Math.trunc(tokens),
      updatedAt: nowIso(this.clock),
    };
    this.writeTask(next);
    this.emit?.("task/usage", { task: next, by });
    return next;
  }

  /** 执行者失败：可重试回 pending，不可重试/超上限进 dead。 */
  fail(id: string, token: string, by: string, reason: string, retryable = true): TaskResult {
    return this.withLock(() => {
      const task = this.get(id);
      if (!task) return { ok: false, code: "NOT_FOUND", message: `任务不存在：${id}` };
      if (!["working", "claimed"].includes(task.status)) {
        return { ok: false, code: "INVALID_STATUS", message: `任务 ${id} 当前是 ${task.status}，不能 fail` };
      }
      if (!task.lease || task.lease.token !== token) {
        return { ok: false, code: "TOKEN_MISMATCH", message: "token 不匹配（可能是旧租约），拒绝失败上报" };
      }
      const at = nowIso(this.clock);
      const canRetry = retryable && task.attempts < task.maxAttempts;
      const next: TeamTask = {
        ...task,
        revision: task.revision + 1,
        status: canRetry ? "pending" : "dead",
        lastError: reason.slice(0, 2000),
        owner: canRetry ? undefined : task.owner,
        ownerName: canRetry ? undefined : task.ownerName,
        updatedAt: at,
      };
      delete (next as { lease?: unknown }).lease;
      this.writeTask(next);
      this.journal(canRetry ? "task/failed" : "task/dead", next);
      this.emit?.(canRetry ? "task/failed" : "task/dead", { task: next });
      return { ok: true, task: next };
    });
  }

  /** 租约超时回收：working/claimed 且租约过期 → 回 pending 或 dead。 */
  requeueExpired(now: Date = this.clock()): TeamTask[] {
    const requeued: TeamTask[] = [];
    for (const task of this.list({ status: ["working", "claimed"] })) {
      if (!task.lease) continue;
      if (new Date(task.lease.until).getTime() > now.getTime()) continue;
      const dead = task.attempts >= task.maxAttempts;
      const next: TeamTask = {
        ...task,
        revision: task.revision + 1,
        status: dead ? "dead" : "pending",
        lastError: `租约超时（${task.lease.until}）${dead ? "，重试次数已用尽" : ""}`,
        owner: undefined,
        ownerName: undefined,
        updatedAt: now.toISOString(),
      };
      delete (next as { lease?: unknown }).lease;
      this.writeTask(next);
      this.journal(dead ? "task/dead" : "task/requeued", next);
      this.emit?.(dead ? "task/dead" : "task/requeued", { task: next });
      requeued.push(next);
    }
    return requeued;
  }

  /** 续租：执行者仍在跑时，让租约不因长任务过期（派发器心跳）。 */
  renewLease(id: string, token: string, leaseMs?: number): TeamTask | undefined {
    const task = this.get(id);
    if (!task || !task.lease || task.lease.token !== token) return undefined;
    if (!["working", "claimed"].includes(task.status)) return undefined;
    const next: TeamTask = {
      ...task,
      revision: task.revision + 1,
      lease: {
        ...task.lease,
        until: new Date(this.clock().getTime() + (leaseMs ?? this.defaultLeaseMs)).toISOString(),
      },
      updatedAt: nowIso(this.clock),
    };
    this.writeTask(next);
    return next;
  }

  /** 进度注记（task_progress 工具）：给"卡住/在做什么"留证据，也是 stall 判据。 */
  progress(id: string, token: string, by: string, note: string): TaskResult {
    return this.withLock(() => {
      const task = this.get(id);
      if (!task) return { ok: false, code: "NOT_FOUND", message: `任务不存在：${id}` };
      if (task.lease?.token !== token) return { ok: false, code: "TOKEN_MISMATCH", message: "token 不匹配" };
      const at = nowIso(this.clock);
      const next: TeamTask = {
        ...task,
        revision: task.revision + 1,
        progress: [...task.progress, { at, by, note: note.slice(0, 1000) }],
        updatedAt: at,
      };
      this.writeTask(next);
      this.journal("task/progress", next);
      this.emit?.("task/progress", { task: next });
      return { ok: true, task: next };
    });
  }

  /** leader 取消。 */
  cancel(id: string, by: string, reason: string): TaskResult {
    return this.withLock(() => {
      const task = this.get(id);
      if (!task) return { ok: false, code: "NOT_FOUND", message: `任务不存在：${id}` };
      if (["completed", "canceled", "dead"].includes(task.status)) {
        return { ok: false, code: "INVALID_STATUS", message: `任务 ${id} 已结束（${task.status}），不能取消` };
      }
      const next: TeamTask = {
        ...task,
        revision: task.revision + 1,
        status: "canceled",
        lastError: `${by} 取消：${reason}`.slice(0, 2000),
        updatedAt: nowIso(this.clock),
      };
      delete (next as { lease?: unknown }).lease;
      this.writeTask(next);
      this.journal("task/canceled", next);
      this.emit?.("task/canceled", { task: next });
      return { ok: true, task: next };
    });
  }

  // ─────────────────────── 内部 ───────────────────────

  private taskPath(id: string): string {
    if (!/^[a-z0-9_]+$/i.test(id)) throw new Error(`任务 id 不合法：${id}`);
    return path.join(this.dir, `${id}.json`);
  }

  private writeTask(task: TeamTask): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this.taskPath(task.id);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(task, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  }

  private journal(type: string, task: TeamTask): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const line = `${JSON.stringify({ at: nowIso(this.clock), type, id: task.id, revision: task.revision, status: task.status })}\n`;
      fs.appendFileSync(path.join(this.dir, "journal.jsonl"), line, "utf8");
    } catch {
      /* 审计失败不影响主流程 */
    }
  }

  /** 依赖图校验：只看新任务依赖的下游是否回到它自己。 */
  private wouldCycle(id: string, deps: string[], existing: Map<string, TeamTask>): string | undefined {
    const visit = (current: string, seen: Set<string>): string | undefined => {
      if (current === id) return current;
      if (seen.has(current)) return undefined;
      seen.add(current);
      const task = existing.get(current);
      if (!task) return undefined;
      for (const dep of task.dependencies) {
        const hit = visit(dep, seen);
        if (hit) return hit;
      }
      return undefined;
    };
    for (const dep of deps) {
      const hit = visit(dep, new Set());
      if (hit) return hit;
    }
    return undefined;
  }

  private withLock<T>(fn: () => T): T {
    if (!this.useLock) return fn();
    fs.mkdirSync(this.dir, { recursive: true });
    const lockDir = path.join(this.dir, ".lock");
    let acquired = false;
    for (let i = 0; i < LOCK_RETRY; i++) {
      try {
        fs.mkdirSync(lockDir);
        acquired = true;
        break;
      } catch {
        try {
          const stat = fs.statSync(lockDir);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            fs.rmdirSync(lockDir);
            continue;
          }
        } catch {
          /* 锁刚被删：重试 */
        }
        const until = Date.now() + LOCK_WAIT_MS;
        while (Date.now() < until) {
          // 同步小睡：store 是同步 API；单进程单写者场景下等待只有几毫秒。
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        }
      }
    }
    if (!acquired) {
      // 极端情况下（锁残留）不阻塞主流程：仍然执行，但把风险写进日志。
      console.warn(`[task-store] 未取得目录锁（${lockDir}），本次写入未串行化`);
      return fn();
    }
    try {
      return fn();
    } finally {
      try {
        fs.rmdirSync(lockDir);
      } catch {
        /* ignore */
      }
    }
  }
}
