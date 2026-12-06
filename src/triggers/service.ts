/**
 * 触发服务（阶段 A）：文件投递箱 + webhook + 定时器 → TriggerEvent → 任务板。
 *
 * 三条硬规则（对应 07 稿的"触发与执行分离""便宜门""零成本"）：
 *   1. 触发只产生持久事件，**不直接调模型**；
 *   2. 路由用规则解析任务书（title/description/acceptance 缺一不可），解析不了就 ignored + 原因；
 *   3. 命中后写 TaskStore，交给既有 Dispatcher 叫醒员工——没任务/没员工时完全不烧 token。
 *
 * 守卫：内容指纹去重（同一文件/同一 webhook 只处理一次）、每分钟事件上限、处理完移入 processed/failed。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "../core/paths.ts";
import type { Emit } from "../domain/index.ts";
import type { TaskStore } from "../team/task-store.ts";
import type { TaskPriority } from "../team/task-types.ts";
import { parseTaskSpec } from "./parse.ts";
import { TriggerStore } from "./store.ts";
import { TimerStore } from "./timers.ts";
import type { TriggerEvent, TriggerKind, TriggerSource, TriggerTimer } from "./types.ts";

export interface TriggerServiceOptions {
  taskStore: TaskStore;
  /** 任务/事件变化后唤醒派发器 */
  kick: () => void;
  emit?: Emit;
  /** 根目录（默认 sessions/triggers） */
  dir?: string;
  /** 投递箱目录（默认 sessions/inbox） */
  inboxDir?: string;
  clock?: () => Date;
  /** 每分钟最多处理多少条触发（默认 30） */
  maxEventsPerMinute?: number;
  /** 投递箱兜底扫描间隔（默认 5000ms；fs.watch 之外的保险） */
  pollMs?: number;
  /** 定时器 tick（默认 10000ms） */
  timerTickMs?: number;
  log?: (line: string) => void;
}

export interface IngestResult {
  event: TriggerEvent;
  duplicate: boolean;
  routed: boolean;
}

export interface TimerInput {
  title: string;
  spec: {
    title: string;
    description: string;
    acceptance: string[];
    assignee?: string;
    role?: string;
    tags?: string[];
    priority?: TaskPriority;
    writeScopes?: string[];
    verify?: boolean;
    tokenBudget?: number;
    maxAttempts?: number;
  };
  everyMs?: number;
  at?: string;
}

export class TriggerService {
  readonly store: TriggerStore;
  readonly timers: TimerStore;
  readonly inboxDir: string;
  private readonly taskStore: TaskStore;
  private readonly kick: () => void;
  private readonly emit?: Emit;
  private readonly clock: () => Date;
  private readonly maxEventsPerMinute: number;
  private readonly pollMs: number;
  private readonly timerTickMs: number;
  private readonly log: (line: string) => void;
  private watcher: fs.FSWatcher | undefined;
  private scanTimer: ReturnType<typeof setInterval> | undefined;
  private timerTimer: ReturnType<typeof setInterval> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private readonly recent: number[] = [];

  constructor(opts: TriggerServiceOptions) {
    const dir = opts.dir ?? path.join(SESSIONS_DIR, "triggers");
    this.inboxDir = opts.inboxDir ?? path.join(SESSIONS_DIR, "inbox");
    this.taskStore = opts.taskStore;
    this.kick = opts.kick;
    this.emit = opts.emit;
    this.clock = opts.clock ?? (() => new Date());
    this.maxEventsPerMinute = opts.maxEventsPerMinute ?? 30;
    this.pollMs = opts.pollMs ?? 5000;
    this.timerTickMs = opts.timerTickMs ?? 10_000;
    this.log = opts.log ?? (() => {});
    this.store = new TriggerStore({ dir, clock: this.clock, ...(opts.emit ? { emit: opts.emit } : {}) });
    this.timers = new TimerStore({ dir, clock: this.clock });
  }

  start(): void {
    for (const sub of ["", "processed", "failed"]) {
      fs.mkdirSync(path.join(this.inboxDir, sub), { recursive: true });
    }
    try {
      this.watcher = fs.watch(this.inboxDir, () => {
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => this.scanInbox(), 120);
      });
    } catch (err) {
      this.log(`[triggers] inbox watch 失败（改用轮询）：${err instanceof Error ? err.message : String(err)}`);
    }
    this.scanTimer = setInterval(() => this.scanInbox(), this.pollMs);
    this.timerTimer = setInterval(() => this.tickTimers(), this.timerTickMs);
    setImmediate(() => {
      this.scanInbox();
      this.tickTimers();
    });
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.timerTimer) clearInterval(this.timerTimer);
    if (this.debounce) clearTimeout(this.debounce);
    this.scanTimer = undefined;
    this.timerTimer = undefined;
    this.debounce = undefined;
  }

  // ─────────────────────── 投递箱 ───────────────────────

  /** 扫描投递箱；返回本轮处理（含 ignored/failed/duplicate）的文件数。 */
  scanInbox(): number {
    let names: string[];
    try {
      names = fs.readdirSync(this.inboxDir, { withFileTypes: true })
        .filter((d) => d.isFile() && /\.(md|json|txt)$/i.test(d.name))
        .map((d) => d.name)
        .sort();
    } catch {
      return 0;
    }
    let handled = 0;
    for (const name of names) {
      const file = path.join(this.inboxDir, name);
      let text: string;
      try {
        const stat = fs.statSync(file);
        if (stat.size > 1024 * 1024) {
          this.moveFile(file, "failed", "too-large");
          handled++;
          continue;
        }
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue; // 正被写入/已删：下一轮再看
      }
      const dedupeKey = `inbox:${TriggerStore.fingerprint(text)}`;
      const seenId = this.store.seen(dedupeKey);
      if (seenId) {
        this.moveFile(file, "processed", "duplicate");
        handled++;
        continue;
      }
      let payload: unknown = text;
      if (/\.json$/i.test(name)) {
        try {
          payload = JSON.parse(text) as unknown;
        } catch {
          payload = text; // 交给路由判 ignored（保留原因）
        }
      }
      const result = this.ingest({ source: "inbox", kind: "new-item", dedupeKey, payload });
      this.moveFile(file, result.event.status === "routed" ? "processed" : "failed", result.event.id);
      handled++;
    }
    return handled;
  }

  // ─────────────────────── webhook ───────────────────────

  ingestWebhook(body: unknown): IngestResult {
    const key = `webhook:${TriggerStore.fingerprint(JSON.stringify(body ?? null))}`;
    return this.ingest({ source: "webhook", kind: "new-item", dedupeKey: key, payload: body });
  }

  /** 通用入口（测试/其它生产者用）。 */
  ingest(input: {
    source: TriggerSource;
    kind: TriggerKind;
    dedupeKey: string;
    payload: unknown;
  }): IngestResult {
    const { event, duplicate } = this.store.ingest(input);
    if (duplicate) {
      return { event, duplicate: true, routed: event.status === "routed" };
    }
    const routed = this.route(event);
    return { event: routed, duplicate: false, routed: routed.status === "routed" };
  }

  // ─────────────────────── 定时器 ───────────────────────

  addTimer(input: TimerInput): { ok: true; timer: TriggerTimer } | { ok: false; error: string } {
    if (!input.title?.trim()) return { ok: false, error: "title 不能为空" };
    const validation = parseTaskSpec(input.spec);
    if (!validation.spec) return { ok: false, error: validation.error ?? "任务书不合法" };
    if ((input.everyMs === undefined) === (input.at === undefined)) {
      return { ok: false, error: "everyMs 与 at 必须二选一" };
    }
    if (input.everyMs !== undefined && (!Number.isInteger(input.everyMs) || input.everyMs < 60_000)) {
      return { ok: false, error: "everyMs 必须 >= 60000（1 分钟）" };
    }
    const now = this.clock();
    const nextAt = input.at ? new Date(input.at) : new Date(now.getTime() + (input.everyMs ?? 0));
    if (Number.isNaN(nextAt.getTime())) return { ok: false, error: `at 不是合法时间：${input.at}` };
    if (!input.at && nextAt.getTime() <= now.getTime()) {
      return { ok: false, error: "下一次触发时间已经过去" };
    }
    const timer: TriggerTimer = {
      id: `tm_${now.getTime().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      title: input.title.trim().slice(0, 200),
      spec: validation.spec,
      ...(input.everyMs !== undefined ? { everyMs: input.everyMs } : {}),
      ...(input.at ? { at: input.at } : {}),
      enabled: true,
      nextAt: nextAt.toISOString(),
      firedCount: 0,
      createdAt: now.toISOString(),
    };
    this.timers.add(timer);
    this.emit?.("trigger/timer", { timer });
    return { ok: true, timer };
  }

  listTimers(): TriggerTimer[] {
    return this.timers.list();
  }

  removeTimer(id: string): boolean {
    const removed = this.timers.remove(id);
    if (removed) this.emit?.("trigger/timer", { removed: id });
    return removed;
  }

  /** 到点定时器 → 触发事件 → 任务。 */
  tickTimers(now: Date = this.clock()): number {
    let fired = 0;
    for (const timer of this.timers.due(now)) {
      const dedupeKey = `timer:${timer.id}:${timer.nextAt}`;
      this.ingest({ source: "timer", kind: "due", dedupeKey, payload: timer.spec });
      this.timers.markFired(timer.id, now);
      fired++;
    }
    return fired;
  }

  // ─────────────────────── 事件列表 ───────────────────────

  listEvents(limit = 50): TriggerEvent[] {
    return this.store.list({ limit });
  }

  // ─────────────────────── 内部：路由 ───────────────────────

  private route(event: TriggerEvent): TriggerEvent {
    // 频控：每分钟处理上限（含 duplicate 之外的新事件）
    const now = this.clock().getTime();
    while (this.recent.length > 0 && now - this.recent[0]! > 60_000) this.recent.shift();
    if (this.recent.length >= this.maxEventsPerMinute) {
      return this.store.mark(event.id, {
        status: "ignored",
        reason: `触发频率超限（>${this.maxEventsPerMinute}/分钟），请稍后再投或调大 triggers.maxEventsPerMinute`,
      })!;
    }
    this.recent.push(now);

    const parsed = parseTaskSpec(event.payload);
    if (!parsed.spec) {
      return this.store.mark(event.id, {
        status: "ignored",
        reason: `未通过规则门：${parsed.error ?? "无法解析任务书"}`,
      })!;
    }
    const created = this.taskStore.create({
      ...parsed.spec,
      createdBy: `trigger:${event.source}`,
      contextId: "triggers",
    });
    if (!created.ok) {
      return this.store.mark(event.id, {
        status: "failed",
        reason: `建任务失败（${created.code}）：${created.message}`,
      })!;
    }
    const routed = this.store.mark(event.id, { status: "routed", taskId: created.task.id })!;
    this.kick();
    this.log(`[triggers] ${event.source}/${event.kind} → 任务 ${created.task.id}（${created.task.title}）`);
    return routed;
  }

  private moveFile(file: string, sub: "processed" | "failed", tag: string): void {
    try {
      const destDir = path.join(this.inboxDir, sub);
      fs.mkdirSync(destDir, { recursive: true });
      const base = path.basename(file).replace(/[^\w.\-\u4e00-\u9fa5]/g, "_");
      const stamp = this.clock().toISOString().replace(/[:.]/g, "-");
      let dest = path.join(destDir, `${stamp}__${tag}__${base}`);
      for (let i = 1; fs.existsSync(dest); i++) {
        dest = path.join(destDir, `${stamp}__${tag}__${i}__${base}`);
      }
      try {
        fs.renameSync(file, dest);
      } catch {
        fs.copyFileSync(file, dest);
        fs.unlinkSync(file);
      }
    } catch (err) {
      this.log(`[triggers] 移动投递文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
