/**
 * 定时生产者（阶段 A）：时间只负责"产出一条触发事件"，不直接投模型。
 *
 * 与旧 schedule 的区别：旧 schedule 到点直接把 prompt 投给会话（触发即执行，容易退化成自检）；
 * 这里到点只写一条 TriggerEvent，由路由层判断"是不是一个带验收的任务"，是才进任务板。
 *
 * 存储：`sessions/triggers/timers.json`（Host 级，原子写）。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "../core/paths.ts";
import type { TriggerTimer } from "./types.ts";

export interface TimerStoreOptions {
  dir?: string;
  clock?: () => Date;
}

export class TimerStore {
  private readonly file: string;
  private readonly clock: () => Date;

  constructor(opts: TimerStoreOptions = {}) {
    const dir = opts.dir ?? path.join(SESSIONS_DIR, "triggers");
    this.file = path.join(dir, "timers.json");
    this.clock = opts.clock ?? (() => new Date());
  }

  list(): TriggerTimer[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as TriggerTimer[];
      return Array.isArray(raw) ? raw.filter((t) => t && typeof t.id === "string") : [];
    } catch {
      return [];
    }
  }

  get(id: string): TriggerTimer | undefined {
    return this.list().find((t) => t.id === id);
  }

  add(timer: TriggerTimer): void {
    const all = this.list();
    all.push(timer);
    this.write(all);
  }

  remove(id: string): boolean {
    const all = this.list();
    const next = all.filter((t) => t.id !== id);
    if (next.length === all.length) return false;
    this.write(next);
    return true;
  }

  /** 到点且启用的定时器。 */
  due(now: Date = this.clock()): TriggerTimer[] {
    return this.list().filter((t) => t.enabled && new Date(t.nextAt).getTime() <= now.getTime());
  }

  /** 触发后推进下一次（周期）或停用（一次性）。 */
  markFired(id: string, now: Date = this.clock()): TriggerTimer | undefined {
    const all = this.list();
    const idx = all.findIndex((t) => t.id === id);
    if (idx < 0) return undefined;
    const timer = all[idx]!;
    const next: TriggerTimer = {
      ...timer,
      firedCount: timer.firedCount + 1,
      lastFiredAt: now.toISOString(),
    };
    if (timer.everyMs !== undefined) {
      next.nextAt = new Date(now.getTime() + timer.everyMs).toISOString();
    } else {
      next.enabled = false;
    }
    all[idx] = next;
    this.write(all);
    return next;
  }

  private write(all: TriggerTimer[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.file);
  }
}
