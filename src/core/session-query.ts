/**
 * session-query（阶段 2 · 2.5）：**跨会话检索** —— 把"过去"变成可查询的状态。
 *
 * 官方对照：
 *   - DSH：`session-query` 服务（listSessions / readSession / filterSessions / filterEvents /
 *     readEvent / traceSession / searchSessions…），`session-query-sqlite` 用 **FTS5** 做带排名全文搜索；
 *     可选 `tool-session-list` 提供只读的 list_workspace/list_session（分页、元数据）。
 *     搜索"与模型看到的对话历史一致"，且**独立于压缩**。
 *   - Claude Code：没有跨会话搜索工具；长期记忆是 **记忆文件**（memdir 的 MEMORY.md 入口 +
 *     类型化记忆文件，200 行/25KB 上限）和 SessionMemory 提炼；历史回顾靠人 `--resume`。
 *
 * 我们的最小实现（零依赖、直接扫 jsonl）：
 *   - `session_list`：元数据（复用 Session.list，最新在前）；
 *   - `session_search`：子串搜索（不区分大小写）语义文本（用户/助手消息、工具结果），返回
 *     sessionId/seq/类型/片段；
 *   - `session_read`：读某个会话的一段事件（有界），用于"引用原文"。
 *
 * 已知差异（文档里标）：没有 FTS 索引/排名（大目录会慢）、没有 filter/trace、没有记忆文件；
 * 会话搜索是**只读**的，不恢复会话、不往当前上下文塞整段历史。
 */

import fs from "node:fs";
import path from "node:path";
import {
  isSealedSegmentName,
  readEventLines,
  sessionActivePath,
  sessionLogPaths,
} from "./session-storage.ts";
import { readBlob } from "./blob-store.ts";

export interface SessionPreview {
  id: string;
  model: string;
  cwd: string;
  updatedAt: string;
  events: number;
  preview: string;
}

export interface SessionHit {
  sessionId: string;
  seq: number;
  type: string;
  snippet: string;
}

export interface SessionLine {
  seq: number;
  type: string;
  text: string;
}

/** 从事件里抽取"模型语义文本"（和模型看到的内容同一来源，尽量少的启发式）。 */
export function semanticText(event: { type: string; data?: Record<string, unknown> }): string {
  const data = event.data ?? {};
  const message = data.message as { content?: Array<Record<string, unknown>> } | undefined;
  if (message?.content) {
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
    return parts.join("\n");
  }
  if (event.type === "segment/handoff") {
    const handoff = data.handoff as { text?: unknown } | undefined;
    return typeof handoff?.text === "string" ? handoff.text : "";
  }
  if (event.type === "tool/result") {
    const blob = data.blob as { id?: unknown } | undefined;
    if (typeof blob?.id === "string") {
      const full = readBlob(blob.id);
      if (full !== undefined) return full;
    }
    if (typeof data.content === "string") return data.content;
  }
  if (typeof data.text === "string") return data.text;
  return "";
}

function readJsonl(filePath: string): Array<{ seq: number; type: string; data: Record<string, unknown> }> {
  const raw = fs.readFileSync(filePath, "utf8");
  const out: Array<{ seq: number; type: string; data: Record<string, unknown> }> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { seq?: number; type?: string; data?: Record<string, unknown> };
      if (typeof parsed.type !== "string") continue;
      out.push({ seq: typeof parsed.seq === "number" ? parsed.seq : out.length, type: parsed.type, data: parsed.data ?? {} });
    } catch {
      /* 坏行跳过：查询工具不该因为一行损坏就全失败 */
    }
  }
  return out;
}

/**
 * 列出会话（最新在前）。
 * 直接读 JSONL 第一行 meta；坏文件跳过。
 */
export function listSessions(dir: string, options: { limit?: number } = {}): SessionPreview[] {
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl") && !isSealedSegmentName(name));
  } catch {
    return [];
  }
  const rows: SessionPreview[] = [];
  for (const name of names) {
    const id = name.slice(0, -".jsonl".length);
    const files = sessionLogPaths(id, dir);
    if (files.length === 0) continue;
    try {
      let meta: { id?: string; model?: string; cwd?: string } | undefined;
      let preview = "";
      let events = 0;
      let updatedAt = 0;
      for (const file of files) {
        const stat = fs.statSync(file);
        updatedAt = Math.max(updatedAt, stat.mtimeMs);
        const lines = readEventLines(file);
        events += lines.length;
        if (!meta) meta = (lines[0]?.data?.meta as typeof meta) ?? undefined;
        if (!preview) {
          for (const event of lines) {
            if (event.type !== "user/message") continue;
            const text = semanticText({ type: "user/message", data: event.data as Record<string, unknown> });
            if (text.trim()) {
              preview = text.slice(0, 60);
              break;
            }
          }
        }
        if (!preview) {
          // 章节会话的第一条（也是唯一上下文）是 segment/handoff；列表预览不能为空
          for (const event of lines) {
            if (event.type !== "segment/handoff") continue;
            const text = semanticText({ type: event.type, data: event.data as Record<string, unknown> });
            if (text.trim()) {
              preview = text.slice(0, 60);
              break;
            }
          }
        }
      }
      if (!meta?.id) continue;
      rows.push({
        id: meta.id,
        model: meta.model ?? "?",
        cwd: meta.cwd ?? "?",
        updatedAt: new Date(updatedAt).toISOString(),
        events,
        preview,
      });
    } catch {
      /* 坏文件跳过 */
    }
  }
  return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, Math.max(1, options.limit ?? 20));
}

/** 在会话里搜子串（大小写不敏感），返回带上下文的片段。 */
export function searchSessions(
  dir: string,
  options: { query: string; sessionId?: string; excludeSessionId?: string; limit?: number; maxHits?: number },
): SessionHit[] {
  const query = options.query.trim();
  if (!query) return [];
  const needle = query.toLowerCase();
  const excluded = options.excludeSessionId;
  const ids = options.sessionId
    ? [options.sessionId]
    : fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl") && !isSealedSegmentName(name))
        .map((name) => name.slice(0, -".jsonl".length));
  const hits: SessionHit[] = [];
  const maxHits = Math.max(1, options.maxHits ?? 20);
  for (const sessionId of ids) {
    if (sessionId === excluded) continue;
    for (const file of sessionLogPaths(sessionId, dir)) {
      let events: ReturnType<typeof readJsonl>;
      try {
        events = readEventLines(file) as ReturnType<typeof readJsonl>;
      } catch {
        continue;
      }
      for (const event of events) {
        const text = semanticText(event);
        if (!text) continue;
        const at = text.toLowerCase().indexOf(needle);
        if (at === -1) continue;
        const start = Math.max(0, at - 60);
        const end = Math.min(text.length, at + query.length + 90);
        hits.push({
          sessionId,
          seq: event.seq,
          type: event.type,
          snippet: `…${text.slice(start, end).replace(/\s+/g, " ").trim()}…`,
        });
        if (hits.length >= (options.limit ?? 50) || hits.length >= maxHits) return hits;
      }
    }
  }
  return hits;
}

/** 读某会话的一段事件（有界；默认最后 60 条）。返回可读行。 */
export function readSession(
  dir: string,
  options: { sessionId: string; fromSeq?: number; toSeq?: number; limit?: number },
): { sessionId: string; lines: SessionLine[]; total: number } {
  const file = sessionActivePath(options.sessionId, dir);
  if (!fs.existsSync(file) && sessionLogPaths(options.sessionId, dir).length === 0) {
    throw new Error(`会话不存在：${options.sessionId}`);
  }
  const events: ReturnType<typeof readJsonl> = [];
  for (const part of sessionLogPaths(options.sessionId, dir)) {
    events.push(...(readEventLines(part) as ReturnType<typeof readJsonl>));
  }
  events.sort((a, b) => a.seq - b.seq);
  const limit = Math.max(1, Math.min(options.limit ?? 60, 200));
  const from = options.fromSeq ?? Math.max(0, events.length - limit);
  const to = options.toSeq ?? from + limit - 1;
  const lines: SessionLine[] = [];
  for (const event of events) {
    if (event.seq < from || event.seq > to) continue;
    if (event.type === "user/message" || event.type === "assistant/message" || event.type === "developer/message") {
      const text = semanticText(event).slice(0, 800);
      if (text) lines.push({ seq: event.seq, type: event.type, text });
    } else if (event.type === "tool/result") {
      const text = semanticText(event).slice(0, 400);
      lines.push({ seq: event.seq, type: `tool/result ${String(event.data.name ?? "")}`.trim(), text });
    } else if (event.type === "todo/write" || event.type === "goal/change" || event.type === "plan/mode") {
      lines.push({ seq: event.seq, type: event.type, text: JSON.stringify(event.data).slice(0, 400) });
    }
  }
  return { sessionId: options.sessionId, lines, total: events.length };
}
