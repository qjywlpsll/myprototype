/**
 * 人类活动打点（**跨进程**）。
 *
 * ============================================================================
 * 为什么需要它：调度宿主不是唯一在跑的进程
 * ============================================================================
 *
 * 定时任务的 `requireIdle` 靠"距最后一次人工输入多久"判断用户是否离开。
 * 但现实中用户可能**一边用 CLI 一边开着 Web 宿主**（或反过来）：
 *
 *   21:18 真实事故：用户在 CLI 里一直在干活，后台的 Web 宿主只记住自己进程里的
 *   最后一次输入（20:48），30 分钟后判定"用户已离开"，触发空档自检并新开一条会话。
 *
 * 只记进程内存必然误判。所以打点写到 sessions/human-activity.json：
 * 任何 harness 进程（CLI / Web）在人工动作时更新它，判定空闲时取"本进程内存 + 文件"
 * 的**较新者**。这样"用户在任意一个入口出现"都算在场。
 *
 * 只记**人工动作**（发消息 / 回答提问 / 停止 / Web 页面在场心跳），不记定时任务
 * 自己触发的运行 —— 否则定时任务会把自己的运行当成"用户还活跃"，从此再也不触发。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "./paths.ts";

/** 打点文件（和会话日志同目录；sessions/ 本身已被 gitignore）。 */
export const HUMAN_ACTIVITY_FILE = path.join(SESSIONS_DIR, "human-activity.json");

/** 记一次人工活动；返回这次打点的时间戳。打点失败不影响主流程。 */
export function markHumanActivity(source = "harness"): number {
  const at = Date.now();
  const payload = JSON.stringify({ at, source: String(source).slice(0, 80) });
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    // 唯一临时名 + rename：两个进程同时打点时不会互相读到半截文件
    const tmp = `${HUMAN_ACTIVITY_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, payload, "utf8");
    fs.renameSync(tmp, HUMAN_ACTIVITY_FILE);
  } catch {
    // rename 在极端情况下会失败（另一个进程刚好删了临时文件等）—— 直接写一次兜底
    try {
      fs.writeFileSync(HUMAN_ACTIVITY_FILE, payload, "utf8");
    } catch {
      /* 打点失败不影响主流程 */
    }
  }
  return at;
}

/** 读最后一次人工活动的时间戳（毫秒）；没有/坏了返回 0。 */
export function lastHumanActivityAt(): number {
  try {
    const parsed = JSON.parse(fs.readFileSync(HUMAN_ACTIVITY_FILE, "utf8")) as { at?: unknown };
    const at = Number(parsed.at);
    if (!Number.isFinite(at) || at <= 0) return 0;
    // 防御：未来时间（手动改过/时钟漂移）最多只认 now
    return Math.min(at, Date.now());
  } catch {
    return 0;
  }
}

/**
 * 综合空闲时长：本进程内存 + 跨进程打点，取**较新者**。
 *
 * 宿主的调度循环用这个判 requireIdle —— 传本进程的 lastHumanInputAt 进来即可。
 * 任何入口（CLI / 另一个 Web 宿主）的人工动作都会刷新打点文件，所以不会把
 * "用户正在另一个进程里干活"误判成"离开了 30 分钟"。
 */
export function idleMsSince(memoryActivityAt: number): number {
  return Math.max(0, Date.now() - Math.max(memoryActivityAt, lastHumanActivityAt()));
}
