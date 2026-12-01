/**
 * 会话标注（重命名 / 归档）。
 *
 * 为什么不写进会话自己的 JSONL：那是**事件日志**，只追加、只能由 loop 写。
 * 标题和归档是"用户的整理动作"，跟这一轮对话发生的事实无关 ——
 * 混进日志会让"重放"多出一类与对话无关的事件，也让日志多一个写者。
 * 所以放在旁挂的 `sessions/index.json` 里（纯 UI 状态，丢了不影响历史）。
 *
 * 写法是**原子替换**：先写 `.tmp` 再 rename。半截 JSON 会让整个侧栏读不出来，
 * 而这个文件是所有会话共用的 —— 一个写坏，全部列表挂掉。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "./paths.ts";

export interface SessionAnnotation {
  /** 用户起的名字（最多 120 字符） */
  title?: string;
  /** 归档 = 从主列表隐藏，仍可在"已归档"里找到 */
  archived?: boolean;
  /** 最后一次整理时间（ISO） */
  updatedAt: string;
}

const ANNOTATIONS_FILE = "index.json";

export function annotationsPath(dir: string = SESSIONS_DIR): string {
  return path.join(dir, ANNOTATIONS_FILE);
}

/** 读全部标注。文件不存在 / 坏了都返回空表（列表不该因为一个坏文件整页挂掉）。 */
export function readAnnotations(dir: string = SESSIONS_DIR): Record<string, SessionAnnotation> {
  let raw: string;
  try {
    raw = fs.readFileSync(annotationsPath(dir), "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, SessionAnnotation> = {};
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const v = value as { title?: unknown; archived?: unknown; updatedAt?: unknown };
    const title = typeof v.title === "string" ? v.title.trim() : "";
    if (!title && v.archived !== true) continue;
    out[id] = {
      ...(title ? { title: title.slice(0, 120) } : {}),
      ...(v.archived === true ? { archived: true } : {}),
      updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : "",
    };
  }
  return out;
}

/**
 * 改一条标注并落盘。
 *
 * `title: null` = 清除自定义标题（回到"首条消息预览"）；`archived: false` = 取消归档。
 */
export function patchAnnotation(
  id: string,
  patch: { title?: string | null; archived?: boolean },
  dir: string = SESSIONS_DIR,
): SessionAnnotation {
  const all = readAnnotations(dir);
  const prev = all[id] ?? { updatedAt: "" };
  const next: SessionAnnotation = { ...prev, updatedAt: new Date().toISOString() };

  if (patch.title !== undefined) {
    const title = (patch.title ?? "").trim().slice(0, 120);
    if (title) next.title = title;
    else delete next.title;
  }
  if (patch.archived !== undefined) {
    if (patch.archived) next.archived = true;
    else delete next.archived;
  }

  all[id] = next;
  const file = annotationsPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), "utf8");
  fs.renameSync(tmp, file);
  return next;
}
