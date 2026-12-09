/**
 * 员工汇报的"定向会话"持久队列。
 *
 * 场景：员工被改绑到某个主会话（reportTo=<sessionId>），但那个会话当前不是活动会话。
 * 宿主不能为了投递一条汇报就切换用户正在看的会话，所以先落到
 * `<sessionsDir>/staff/reports/<sessionId>.jsonl`，等该会话下一次 startRun 时
 * 用 `preloadDelivery` 注入。这样跨进程重启也不会丢。
 *
 * 只做文件读写；投递语义由 server 的 wakeLeaderWith / startRun 决定。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "../core/paths.ts";

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function reportsDir(sessionsDir: string = SESSIONS_DIR): string {
  return path.join(sessionsDir, "staff", "reports");
}

export function reportQueuePath(sessionId: string, sessionsDir: string = SESSIONS_DIR): string {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`会话 id 不合法："${sessionId}"`);
  return path.join(reportsDir(sessionsDir), `${sessionId}.jsonl`);
}

/** 追加一条定向汇报（失败不 throw，返回 false）。 */
export function appendSessionReport(
  sessionId: string,
  text: string,
  source: string,
  sessionsDir: string = SESSIONS_DIR,
): boolean {
  try {
    const file = reportQueuePath(sessionId, sessionsDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), text, source }) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

/** 取走某个会话积压的汇报（读后清空；坏行跳过）。 */
export function takeSessionReports(
  sessionId: string,
  sessionsDir: string = SESSIONS_DIR,
): string[] {
  let file: string;
  try {
    file = reportQueuePath(sessionId, sessionsDir);
  } catch {
    return [];
  }
  if (!fs.existsSync(file)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { text?: unknown };
      if (typeof parsed.text === "string" && parsed.text.trim()) out.push(parsed.text);
    } catch {
      /* 坏行跳过 */
    }
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* 删不掉就留着：下一次会重复投递一次，但不会丢 */
  }
  return out;
}

/** 某个会话是否有积压汇报（UI/调试用）。 */
export function hasQueuedReports(sessionId: string, sessionsDir: string = SESSIONS_DIR): boolean {
  try {
    return fs.existsSync(reportQueuePath(sessionId, sessionsDir));
  } catch {
    return false;
  }
}
