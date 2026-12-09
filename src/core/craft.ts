/**
 * 技能沉淀库（craft）：命令 / 做事方式 / 常用路径 / 环境事实 / 现有技能索引。
 *
 * 为什么不复用 `skills/`：
 * - `skills/` 的目录（名字 + 摘要）**每轮都会进前言**，适合"任务技能"，不适合一堆
 *   环境事实与路径；这里的内容只在需要时通过 `craft_search` / `craft_read` 取。
 * - 沉淀库允许 agent 随手写、用户在看板里改；它不是指令文件，而是可检索的经验账本。
 *
 * 存储：`<memoryDir>/craft.jsonl`（一行一条，原子整文件重写；坏行跳过）。
 * 与记忆同目录，跟 L1/L2/L3 一样受 `HARNESS_MEMORY_DIR` 控制、默认 gitignored。
 */

import fs from "node:fs";
import path from "node:path";
import { MEMORY_DIR } from "./memory.ts";

export const CRAFT_BODY_MAX_CHARS = 8000;
export const CRAFT_TITLE_MAX_CHARS = 120;
export const CRAFT_KEYWORDS_MAX = 12;
export const CRAFT_KINDS = ["command", "howto", "path", "env", "skill", "note"] as const;
export type CraftKind = (typeof CRAFT_KINDS)[number];

export interface CraftEntry {
  id: string;
  kind: CraftKind;
  title: string;
  keywords: string[];
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface CraftWriteInput {
  id?: string;
  kind?: string;
  title: string;
  keywords?: string[];
  body: string;
}

export interface CraftWriteResult {
  ok: boolean;
  entry?: CraftEntry;
  reason?: string;
}

export function craftFilePath(dir: string = MEMORY_DIR): string {
  return path.join(dir, "craft.jsonl");
}

function nowIso(): string {
  return new Date().toISOString();
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function writeFileAtomic(file: string, body: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, body, "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.writeFileSync(file, body, "utf8");
    } catch {
      throw err;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeKind(value: unknown): CraftKind {
  return typeof value === "string" && (CRAFT_KINDS as readonly string[]).includes(value)
    ? (value as CraftKind)
    : "note";
}

function normalizeKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = String(item ?? "").trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text.slice(0, 40));
    if (out.length >= CRAFT_KEYWORDS_MAX) break;
  }
  return out;
}

function normalizeEntry(raw: unknown, fallbackId?: string): CraftEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === "string" && raw.id ? raw.id : fallbackId;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const body = typeof raw.body === "string" ? raw.body.trim() : "";
  if (!id || !title || !body) return undefined;
  return {
    id,
    kind: normalizeKind(raw.kind),
    title: title.slice(0, CRAFT_TITLE_MAX_CHARS),
    keywords: normalizeKeywords(raw.keywords),
    body,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

/** 读全部条目（坏行跳过；文件不存在返回空数组）。 */
export function readCraft(dir: string = MEMORY_DIR): CraftEntry[] {
  const file = craftFilePath(dir);
  if (!fs.existsSync(file)) return [];
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
  const out: CraftEntry[] = [];
  let index = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      index++;
      continue;
    }
    const entry = normalizeEntry(parsed, `craft_legacy_${index}`);
    index++;
    if (entry) out.push(entry);
  }
  return out;
}

export function getCraft(id: string, dir: string = MEMORY_DIR): CraftEntry | undefined {
  if (!id) return undefined;
  return readCraft(dir).find((entry) => entry.id === id);
}

function normalizeQueryText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** 按关键词搜索（标题/关键词/正文）；空 query = 最近更新的条目。 */
export function searchCraft(
  query: string,
  opts: { dir?: string; kind?: string; limit?: number } = {},
): CraftEntry[] {
  const dir = opts.dir ?? MEMORY_DIR;
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 10)));
  const kind = opts.kind && (CRAFT_KINDS as readonly string[]).includes(opts.kind) ? opts.kind : undefined;
  const all = readCraft(dir).filter((entry) => !kind || entry.kind === kind);
  const q = normalizeQueryText(query);
  if (!q) {
    return all.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")).slice(0, limit);
  }
  const terms = q.split(/[\s,，、;；:：]+/).filter(Boolean);
  const scored = all.map((entry) => {
    const hay = `${entry.title} ${entry.keywords.join(" ")} ${entry.body}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (!term) continue;
      if (hay.includes(term)) score += 1;
      if (entry.title.toLowerCase().includes(term)) score += 2;
      if (entry.keywords.some((kw) => kw.toLowerCase().includes(term))) score += 2;
    }
    return { entry, score };
  });
  return scored
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || (b.entry.updatedAt || "").localeCompare(a.entry.updatedAt || ""))
    .slice(0, limit)
    .map((item) => item.entry);
}

/** 新建或更新一条沉淀。id 不存在时按新增处理；不 throw，失败返回 reason。 */
export function writeCraft(input: CraftWriteInput, dir: string = MEMORY_DIR): CraftWriteResult {
  const title = String(input.title ?? "").trim();
  const body = String(input.body ?? "").trim();
  if (!title) return { ok: false, reason: "title 不能为空" };
  if (!body) return { ok: false, reason: "body 不能为空" };
  if (body.length > CRAFT_BODY_MAX_CHARS) {
    return { ok: false, reason: `body 上限 ${CRAFT_BODY_MAX_CHARS} 字符（当前 ${body.length}）` };
  }
  const all = readCraft(dir);
  const id = input.id?.trim();
  const existingIndex = id ? all.findIndex((entry) => entry.id === id) : -1;
  if (id && existingIndex < 0) return { ok: false, reason: `没有 id 为 ${id} 的沉淀条目` };
  const now = nowIso();
  const entry: CraftEntry = {
    id: id ?? `craft_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    kind: normalizeKind(input.kind),
    title: title.slice(0, CRAFT_TITLE_MAX_CHARS),
    keywords: normalizeKeywords(input.keywords),
    body,
    createdAt: existingIndex >= 0 ? all[existingIndex]!.createdAt || now : now,
    updatedAt: now,
  };
  if (existingIndex >= 0) all[existingIndex] = entry;
  else all.push(entry);
  try {
    writeFileAtomic(craftFilePath(dir), all.map((row) => JSON.stringify(row)).join("\n") + (all.length ? "\n" : ""));
    return { ok: true, entry };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
