/**
 * schedule（阶段 2 · 2.4）：**Host 拥有的定时任务**。
 *
 * ============================================================================
 * 一、官方对照（先读的事实）
 * ============================================================================
 *
 * DSH（`schedule/` + `tool-schedule/`）：
 *   - 任务属于 **Host**，不属于某个会话；持久化，Host 重启后仍在；
 *   - `rrule` 是 **RFC 5545 子集**：一行 DTSTART + 一行 RRULE；
 *   - `target` 决定投递目标：this_session / new_once / new；
 *   - 到期任务作为**普通 follow-up 消息**进入目标 Session（不是通知/邮件）；
 *   - 4 个工具：create / list / view / edit（edit 支持暂停/恢复/删除，带 expectedUpdatedAt 冲突检测）。
 *
 * Claude Code（`ScheduleCronTool`）：
 *   - 3 个工具：CronCreate / CronDelete / CronList，用 **cron 表达式**；
 *   - 默认**只存在内存**（进程退出即消失）；`durable: true` 才写
 *     `.claude/scheduled_tasks.json`；
 *   - 区分 **one-shot**（recurring=false，触发一次即删）与 **recurring**（到期续算，超过
 *     最大寿命自动过期）；`/loop` 技能用 cron 实现"循环跑"。
 *
 * 一句话：**两边都把定时任务当"宿主状态"，不是会话状态**；区别是 DSH 用 RRULE + 明确投递目标，
 * Claude 用 cron + 默认内存。
 *
 * ============================================================================
 * 二、我们的实现（Host 级、持久化、RRULE 子集、投递到会话）
 * ============================================================================
 *
 *   - 存储：`sessions/schedules.json`（Host 级文件，和会话日志分开）；
 *   - 规则：`DTSTART` + `RRULE` 两行；支持 FREQ=DAILY|WEEKLY、INTERVAL、
 *     BYHOUR、BYMINUTE、COUNT、UNTIL（其余字段明确拒绝，不静默忽略）；
 *   - 投递：`this_session`（当前活动会话，没有就新开一轮）/ `new`（每次都新开一轮）；
 *   - 调度：只有 Web 宿主（`src/server`）跑调度循环；CLI 是一次性进程，不注册这些工具；
 *   - 到期后作为普通 user 消息进入目标会话（source=schedule），并记一条 `schedule/fire`。
 */

import fs from "node:fs";
import path from "node:path";

export interface ScheduleTask {
  id: string;
  title: string;
  /** 每次触发投递的指令 */
  prompt: string;
  /** 原始 rrule（DTSTART + RRULE 两行） */
  rrule: string;
  target: "this_session" | "new";
  active: boolean;
  /**
   * 只在"用户离开"时才触发（距最后一次人工输入超过 idleAfterMs）。
   *
   * 为什么需要它：定时任务默认到点就跑，但"自检盘点"这类任务在用户正聊着的时候
   * 插进来只会打断人。所以把"要不要跑"的判定权交给宿主：空闲才跑，否则跳过本次。
   */
  requireIdle?: boolean;
  /** requireIdle 的阈值（毫秒）。默认 30 分钟。 */
  idleAfterMs?: number;
  /**
   * 复用固定的会话（同一个 key 永远用同一条会话）。
   *
   * 为什么需要它：每 30 分钟新开一条会话，一天就是 48 条，侧栏会被刷满。
   * 自检类任务应该持续往同一条会话里追加，这样"历次盘点"是一条连贯的记录。
   */
  sessionKey?: string;
  /**
   * sessionKey 实际落到的会话 id（**持久化在任务里**）。
   *
   * 为什么不能只存进程内存：宿主一重启映射就丢，下一次触发又新开一条会话 ——
   * 2026-12-03 的真实事故就是这么来的。写进 schedules.json 才能跨重启复用。
   */
  lastSessionId?: string;
  /** 下一次触发时间（ISO） */
  nextAt: string;
  /** 已触发次数 */
  firedCount: number;
  createdAt: string;
  updatedAt: string;
  lastFiredAt?: string;
}

export interface ParsedRrule {
  start: Date;
  freq: "DAILY" | "WEEKLY";
  interval: number;
  byHour: number[];
  byMinute: number[];
  count?: number;
  until?: Date;
  /** DTSTART 带 Z（UTC）时，所有日期计算也按 UTC 做，避免本地时区漂移 */
  utc: boolean;
}

export type ScheduleErrorCode =
  | "SCHEDULE_INVALID"
  | "SCHEDULE_NOT_FOUND"
  | "SCHEDULE_EXHAUSTED";

export class ScheduleError extends Error {
  readonly code: ScheduleErrorCode;
  constructor(code: ScheduleErrorCode, message: string) {
    super(message);
    this.name = "ScheduleError";
    this.code = code;
  }
}

/** 解析 `DTSTART:20261129T120000Z` / `DTSTART:20261129T120000` + `RRULE:FREQ=...;...`。 */
export function parseRrule(rrule: string): ParsedRrule {
  const lines = rrule
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const dtstartLine = lines.find((line) => /^DTSTART[;:]/i.test(line));
  const rruleLine = lines.find((line) => /^RRULE:/i.test(line));
  if (!dtstartLine || !rruleLine) {
    throw new ScheduleError("SCHEDULE_INVALID", "rrule 必须包含两行：DTSTART:... 和 RRULE:...");
  }
  const { date: start, utc } = parseDtstart(dtstartLine);
  const fields = new Map<string, string>();
  for (const part of rruleLine.slice("RRULE:".length).split(";")) {
    const [rawKey, rawValue] = part.split("=");
    if (!rawKey || rawValue === undefined) {
      throw new ScheduleError("SCHEDULE_INVALID", `RRULE 片段不合法：${part}`);
    }
    fields.set(rawKey.trim().toUpperCase(), rawValue.trim().toUpperCase());
  }
  const freq = fields.get("FREQ");
  if (freq !== "DAILY" && freq !== "WEEKLY") {
    throw new ScheduleError("SCHEDULE_INVALID", `只支持 FREQ=DAILY 或 FREQ=WEEKLY（收到 ${freq ?? "空"}）`);
  }
  const allowed = new Set(["FREQ", "INTERVAL", "BYHOUR", "BYMINUTE", "COUNT", "UNTIL"]);
  for (const key of fields.keys()) {
    if (!allowed.has(key)) throw new ScheduleError("SCHEDULE_INVALID", `不支持的 RRULE 字段：${key}`);
  }
  const interval = fields.has("INTERVAL") ? positiveInt(fields.get("INTERVAL")!, "INTERVAL") : 1;
  const startHour = utc ? start.getUTCHours() : start.getHours();
  const startMinute = utc ? start.getUTCMinutes() : start.getMinutes();
  const byHour = fields.has("BYHOUR") ? listOfInts(fields.get("BYHOUR")!, 0, 23, "BYHOUR") : [startHour];
  const byMinute = fields.has("BYMINUTE") ? listOfInts(fields.get("BYMINUTE")!, 0, 59, "BYMINUTE") : [startMinute];
  const count = fields.has("COUNT") ? positiveInt(fields.get("COUNT")!, "COUNT") : undefined;
  const until = fields.has("UNTIL") ? parseUntil(fields.get("UNTIL")!) : undefined;
  if (count !== undefined && until !== undefined) {
    throw new ScheduleError("SCHEDULE_INVALID", "COUNT 和 UNTIL 只能二选一");
  }
  return { start, freq, interval, byHour, byMinute, utc, ...(count ? { count } : {}), ...(until ? { until } : {}) };
}

function parseDtstart(line: string): { date: Date; utc: boolean } {
  const match = /^DTSTART(?:;TZID=[^:]+)?:(\d{8}T\d{6})(Z?)$/i.exec(line);
  if (!match) throw new ScheduleError("SCHEDULE_INVALID", `DTSTART 格式不对：${line}`);
  const [, stamp, zulu] = match as unknown as [string, string, string];
  const iso = `${stamp!.slice(0, 4)}-${stamp!.slice(4, 6)}-${stamp!.slice(6, 8)}T${stamp!.slice(9, 11)}:${stamp!.slice(11, 13)}:${stamp!.slice(13, 15)}${zulu ? "Z" : ""}`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new ScheduleError("SCHEDULE_INVALID", `DTSTART 不是合法时间：${line}`);
  return { date, utc: zulu === "Z" };
}

function parseUntil(value: string): Date {
  const match = /^(\d{8}T\d{6})(Z?)$/.exec(value);
  if (!match) throw new ScheduleError("SCHEDULE_INVALID", `UNTIL 格式不对：${value}`);
  return parseDtstart(`DTSTART:${value}`).date;
}

function positiveInt(value: string, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new ScheduleError("SCHEDULE_INVALID", `${field} 必须是正整数`);
  return n;
}

function listOfInts(value: string, min: number, max: number, field: string): number[] {
  const parts = value.split(",").map((part) => Number(part));
  if (parts.length === 0 || parts.some((n) => !Number.isInteger(n) || n < min || n > max)) {
    throw new ScheduleError("SCHEDULE_INVALID", `${field} 必须是 ${min}..${max} 的整数（可逗号分隔）`);
  }
  return [...new Set(parts)].sort((a, b) => a - b);
}

/**
 * 计算 `after` 之后的下一次触发时间。
 *
 * 做法：从「至少 start 之后」开始按分钟步进（跳过整段不匹配的日期），
 * 命中 DAILY/WEEKLY 的日期节奏 + BYHOUR/BYMINUTE 即返回。
 * 搜索上限 366 天（覆盖 DAILY/WEEKLY + INTERVAL 的常见用法）。
 */
export function nextOccurrence(parsed: ParsedRrule, after: Date): Date | null {
  const utc = parsed.utc;
  const year = (d: Date) => (utc ? d.getUTCFullYear() : d.getFullYear());
  const month = (d: Date) => (utc ? d.getUTCMonth() : d.getMonth());
  const date = (d: Date) => (utc ? d.getUTCDate() : d.getDate());
  const hour = (d: Date) => (utc ? d.getUTCHours() : d.getHours());
  const minute = (d: Date) => (utc ? d.getUTCMinutes() : d.getMinutes());
  const weekday = (d: Date) => (utc ? d.getUTCDay() : d.getDay());
  const second = utc ? parsed.start.getUTCSeconds() : parsed.start.getSeconds();
  const withSecond = (d: Date): Date => {
    const copy = new Date(d.getTime());
    if (utc) copy.setUTCSeconds(second, 0);
    else copy.setSeconds(second, 0);
    return copy;
  };
  const dayStart = (d: Date) => (utc ? new Date(Date.UTC(year(d), month(d), date(d))) : new Date(year(d), month(d), date(d)));
  const startDay = dayStart(parsed.start);

  // 从 after 所在分钟开始逐分钟扫（最多 366 天）；命中"日期节奏 + BYHOUR/BYMINUTE"且
  // **严格晚于 after、且不早于 DTSTART** 才算下一次。
  const from = new Date(after.getTime());
  if (utc) from.setUTCSeconds(0, 0);
  else from.setSeconds(0, 0);
  const limit = after.getTime() + 366 * 24 * 60 * 60 * 1000;
  for (let t = from.getTime(); t <= limit; t += 60_000) {
    const cursor = new Date(t);
    const day = dayStart(cursor);
    const dayDelta = Math.round((day.getTime() - startDay.getTime()) / 86_400_000);
    if (dayDelta < 0) continue;
    let dayMatches = false;
    if (parsed.freq === "DAILY") {
      dayMatches = dayDelta % parsed.interval === 0;
    } else {
      const weekDelta = Math.round((day.getTime() - startDay.getTime()) / (7 * 86_400_000));
      dayMatches = weekday(day) === weekday(startDay) && weekDelta % parsed.interval === 0;
    }
    if (!dayMatches) continue;
    if (!parsed.byHour.includes(hour(cursor)) || !parsed.byMinute.includes(minute(cursor))) continue;
    const candidate = withSecond(cursor);
    if (candidate.getTime() <= after.getTime()) continue;
    if (candidate.getTime() < parsed.start.getTime()) continue;
    if (parsed.until && candidate.getTime() > parsed.until.getTime()) return null;
    return candidate;
  }
  return null;
}

/** 规则是否已经耗尽（COUNT/UNTIL）。 */
export function isExhausted(parsed: ParsedRrule, firedCount: number, next: Date | null): boolean {
  if (next === null) return true;
  if (parsed.count !== undefined && firedCount >= parsed.count) return true;
  if (parsed.until !== undefined && next.getTime() > parsed.until.getTime()) return true;
  return false;
}

export function newScheduleId(): string {
  return `sch_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

// ─────────────────────── 存储（Host 级文件） ───────────────────────

export class ScheduleStore {
  readonly filePath: string;
  private tasks: ScheduleTask[] = [];

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { tasks?: ScheduleTask[] };
      this.tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
    } catch {
      this.tasks = [];
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ tasks: this.tasks }, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  list(options: { active?: boolean } = {}): ScheduleTask[] {
    const filtered = options.active === undefined ? this.tasks : this.tasks.filter((task) => task.active === options.active);
    return [...filtered].sort((a, b) => a.nextAt.localeCompare(b.nextAt));
  }

  get(id: string): ScheduleTask | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  add(task: ScheduleTask): ScheduleTask {
    this.tasks.push(task);
    this.persist();
    return task;
  }

  update(id: string, patch: Partial<ScheduleTask>): ScheduleTask {
    const task = this.get(id);
    if (!task) throw new ScheduleError("SCHEDULE_NOT_FOUND", `找不到定时任务 ${id}`);
    Object.assign(task, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    return task;
  }

  remove(id: string): ScheduleTask {
    const task = this.get(id);
    if (!task) throw new ScheduleError("SCHEDULE_NOT_FOUND", `找不到定时任务 ${id}`);
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.persist();
    return task;
  }

  /** 取出所有已到期任务（Host 调度循环用）。 */
  due(now: Date): ScheduleTask[] {
    return this.tasks.filter((task) => task.active && new Date(task.nextAt).getTime() <= now.getTime());
  }

  /** 触发一次：firedCount+1、nextAt 续算；耗尽则 active=false。 */
  markFired(task: ScheduleTask, now: Date): ScheduleTask {
    const parsed = parseRrule(task.rrule);
    const firedCount = task.firedCount + 1;
    const next = nextOccurrence(parsed, now);
    const exhausted = isExhausted(parsed, firedCount, next);
    return this.update(task.id, {
      firedCount,
      lastFiredAt: now.toISOString(),
      ...(next ? { nextAt: next.toISOString() } : { nextAt: task.nextAt }),
      active: !exhausted,
    });
  }
}
