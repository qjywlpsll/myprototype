/**
 * 触发事件库（Host 级、零依赖）。
 *
 * 与 TaskStore 同款范式：`sessions/triggers/events/<id>.json` 每事件一文件 + 原子写 + 目录锁；
 * `dedupe.json` 记最近处理过的 dedupeKey（有界），保证"同一事件/同一文件只处理一次"；
 * `journal.jsonl` 追加审计（received/routed/ignored/failed）。
 *
 * 为什么不做成"内存队列"：进程一崩，触发就丢；而触发往往是外部世界已经发生的事实
 * （文件已投递、webhook 已发出），丢了就永远补不回来。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "../core/paths.ts";
import type { TriggerEvent, TriggerIngest, TriggerStatus } from "./types.ts";

export interface TriggerStoreOptions {
  dir?: string;
  clock?: () => Date;
  emit?: (type: string, data: Record<string, unknown>) => void;
  lock?: boolean;
  /** dedupe 表保留多少条（默认 5000） */
  dedupeLimit?: number;
}

const LOCK_STALE_MS = 30_000;

export class TriggerStore {
  private readonly dir: string;
  private readonly eventsDir: string;
  private readonly dedupePath: string;
  private readonly clock: () => Date;
  private readonly emit?: (type: string, data: Record<string, unknown>) => void;
  private readonly useLock: boolean;
  private readonly dedupeLimit: number;
  /** dedupeKey → eventId（按最近使用排序，超出上限丢最旧） */
  private dedupe = new Map<string, string>();
  private dedupeLoaded = false;

  constructor(opts: TriggerStoreOptions = {}) {
    this.dir = opts.dir ?? path.join(SESSIONS_DIR, "triggers");
    this.eventsDir = path.join(this.dir, "events");
    this.dedupePath = path.join(this.dir, "dedupe.json");
    this.clock = opts.clock ?? (() => new Date());
    this.emit = opts.emit;
    this.useLock = opts.lock !== false;
    this.dedupeLimit = opts.dedupeLimit ?? 5000;
  }

  get directory(): string {
    return this.dir;
  }

  /** 幂等检查：这个 dedupeKey 是否处理过。 */
  seen(dedupeKey: string): string | undefined {
    this.loadDedupe();
    return this.dedupe.get(dedupeKey);
  }

  /** 收一条触发事件。duplicate=true 时返回已存在的旧事件，不重复落盘。 */
  ingest(input: TriggerIngest): { event: TriggerEvent; duplicate: boolean } {
    return this.withLock(() => {
      this.loadDedupe();
      const existingId = this.dedupe.get(input.dedupeKey);
      if (existingId) {
        const existing = this.get(existingId);
        if (existing) return { event: existing, duplicate: true };
      }
      const at = this.clock().toISOString();
      const id = `tr_${this.clock().getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const event: TriggerEvent = {
        id,
        source: input.source,
        kind: input.kind,
        dedupeKey: input.dedupeKey,
        payload: input.payload,
        receivedAt: at,
        updatedAt: at,
        status: "new",
      };
      this.writeEvent(event);
      this.rememberDedupe(input.dedupeKey, id);
      this.journal("trigger/received", event);
      this.emit?.("trigger/received", { trigger: event });
      return { event, duplicate: false };
    });
  }

  get(id: string): TriggerEvent | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.eventPath(id), "utf8")) as TriggerEvent;
    } catch {
      return undefined;
    }
  }

  list(filter: { status?: readonly TriggerStatus[]; source?: string; limit?: number } = {}): TriggerEvent[] {
    let files: string[];
    try {
      files = fs.readdirSync(this.eventsDir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const rows: TriggerEvent[] = [];
    for (const name of files) {
      try {
        const event = JSON.parse(fs.readFileSync(path.join(this.eventsDir, name), "utf8")) as TriggerEvent;
        if (!event?.id) continue;
        if (filter.status && !filter.status.includes(event.status)) continue;
        if (filter.source && event.source !== filter.source) continue;
        rows.push(event);
      } catch {
        /* 坏文件跳过：一条坏触发不该让面板挂掉 */
      }
    }
    rows.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    return (filter.limit ?? 50) > 0 ? rows.slice(0, filter.limit ?? 50) : rows;
  }

  mark(id: string, patch: Partial<Pick<TriggerEvent, "status" | "reason" | "taskId">>): TriggerEvent | undefined {
    return this.withLock(() => {
      const event = this.get(id);
      if (!event) return undefined;
      const next: TriggerEvent = { ...event, ...patch, updatedAt: this.clock().toISOString() };
      this.writeEvent(next);
      this.journal(`trigger/${next.status}`, next);
      this.emit?.(`trigger/${next.status}`, { trigger: next });
      return next;
    });
  }

  /** 内容指纹：文件投递/ webhook 用它做幂等键。 */
  static fingerprint(input: string | Buffer): string {
    return crypto.createHash("sha1").update(input).digest("hex").slice(0, 16);
  }

  // ─────────────────────── 内部 ───────────────────────

  private eventPath(id: string): string {
    if (!/^[a-z0-9_]+$/i.test(id)) throw new Error(`触发 id 不合法：${id}`);
    return path.join(this.eventsDir, `${id}.json`);
  }

  private writeEvent(event: TriggerEvent): void {
    fs.mkdirSync(this.eventsDir, { recursive: true });
    const file = this.eventPath(event.id);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(event, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  }

  private journal(type: string, event: TriggerEvent): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(
        path.join(this.dir, "journal.jsonl"),
        `${JSON.stringify({ at: this.clock().toISOString(), type, id: event.id, source: event.source, status: event.status })}\n`,
        "utf8",
      );
    } catch {
      /* 审计失败不影响主流程 */
    }
  }

  private loadDedupe(): void {
    if (this.dedupeLoaded) return;
    this.dedupeLoaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.dedupePath, "utf8")) as Array<[string, string]>;
      if (Array.isArray(raw)) for (const [key, id] of raw) this.dedupe.set(key, id);
    } catch {
      /* 没有/坏了：从空表开始；已处理文件靠"移到 processed/"兜底 */
    }
  }

  private rememberDedupe(key: string, id: string): void {
    this.dedupe.set(key, id);
    while (this.dedupe.size > this.dedupeLimit) {
      const first = this.dedupe.keys().next().value as string | undefined;
      if (first === undefined) break;
      this.dedupe.delete(first);
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.dedupePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...this.dedupe.entries()]), "utf8");
      fs.renameSync(tmp, this.dedupePath);
    } catch {
      /* 幂等表写失败：下一条可能重复；由"文件移走"与事件状态兜底 */
    }
  }

  private withLock<T>(fn: () => T): T {
    if (!this.useLock) return fn();
    fs.mkdirSync(this.dir, { recursive: true });
    const lockDir = path.join(this.dir, ".lock");
    let acquired = false;
    for (let i = 0; i < 40; i++) {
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
          /* 锁刚被删 */
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      }
    }
    if (!acquired) {
      console.warn(`[trigger-store] 未取得目录锁（${lockDir}），本次写入未串行化`);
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
