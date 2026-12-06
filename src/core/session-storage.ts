/**
 * 会话真源的存储布局：活动分段 + 封存分段 + manifest + 压缩台账。
 *
 * 设计目标（2026-12-05 用户拍板）：
 *   - 真源按条数/字节/轮次封段，不再无限追加到单文件；
 *   - 每个封存段有大小、时间范围、sha256；活动段固定是 <id>.jsonl；
 *   - 封存段不得被伪装成独立会话（文件名带 .seg-NNNN.），列表/检索要跳过；
 *   - manifest 是段落的装箱清单；台账记压缩水位。
 *
 * 这里只做"文件与清单"的底层操作，事件语义在 session.ts。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { SESSIONS_DIR } from "./paths.ts";

/** 单段最多事件数（默认 5000，和用户方案一致）。 */
export const DEFAULT_SEGMENT_MAX_EVENTS = 5000;
/** 单段最多字节（默认 64MiB；条数不是字节，必须双阈值）。 */
export const DEFAULT_SEGMENT_MAX_BYTES = 64 * 1024 * 1024;
/** 单段硬上限：超过这个值即使不在 turn 边界也必须封段（防止单文件膨胀）。 */
export const SEGMENT_HARD_MAX_BYTES = 128 * 1024 * 1024;

export interface SegmentInfo {
  segmentId: number;
  /** 相对 SESSIONS_DIR 的文件名（封存段） */
  file: string;
  startSeq: number;
  endSeq: number;
  startAt: string;
  endAt: string;
  bytes: number;
  sha256: string;
  status: "sealed";
  /** 已冷归档：原文件被 gzip 移走，从 archiveFile 读 */
  archived?: boolean;
  archiveFile?: string;
}

export interface SegmentManifest {
  sessionId: string;
  version: 1;
  /** 已封存段（按 segmentId 升序）；活动段永远是 <sessionId>.jsonl，不在这里。 */
  segments: SegmentInfo[];
  /** 封段进行中：先写 pending，再 rename；崩溃后加载可据此恢复未登记段。 */
  pending?: SegmentInfo;
  updatedAt: string;
}

export interface CompactionLedgerRecord {
  /** 行类型：让台账行能被通用 readEventLines 读取（它只收带 type 的 JSON 行）。 */
  type?: "compaction/ledger";
  id: string;
  at: string;
  /** 本次压缩覆盖的逻辑区间（原文 seq） */
  startSeq: number;
  endSeq: number;
  /** 被锚点等切开的实际 region（每个 region 都是原文 seq 区间） */
  regions: Array<{ startSeq: number; endSeq: number }>;
  /** 本次写入的 compaction/summary 事件 seq */
  summarySeqs: number[];
  artifact: "summary";
  version: number;
  status: "committed" | "superseded";
  supersedes?: string;
}

export function sessionActivePath(id: string, dir: string = SESSIONS_DIR): string {
  return path.join(dir, `${id}.jsonl`);
}

export function sessionManifestPath(id: string, dir: string = SESSIONS_DIR): string {
  return path.join(dir, `${id}.segments.json`);
}

export function sessionLedgerPath(id: string, dir: string = SESSIONS_DIR): string {
  return path.join(dir, `${id}.compactions.jsonl`);
}

export function isSealedSegmentName(name: string): boolean {
  return /\.seg-\d{4,}\.jsonl$/.test(name);
}

/** 封存段文件名：<sessionId>.seg-0001.jsonl */
export function segmentFileName(sessionId: string, segmentId: number): string {
  return `${sessionId}.seg-${String(segmentId).padStart(4, "0")}.jsonl`;
}

/** 读取 manifest；不存在/损坏返回 undefined（调用方按旧单文件兼容处理）。 */
export function readManifest(id: string, dir: string = SESSIONS_DIR): SegmentManifest | undefined {
  const file = sessionManifestPath(id, dir);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SegmentManifest;
    if (!parsed || parsed.sessionId !== id || !Array.isArray(parsed.segments)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** 原子写 manifest。 */
export function writeManifest(manifest: SegmentManifest, dir: string = SESSIONS_DIR): void {
  const file = sessionManifestPath(manifest.sessionId, dir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

/** 封存段文件列表（按 manifest 顺序，只返回存在的文件；支持冷归档 gzip）。 */
export function sealedSegmentPaths(id: string, dir: string = SESSIONS_DIR): string[] {
  const manifest = readManifest(id, dir);
  if (!manifest) return [];
  const segs = [...manifest.segments, ...(manifest.pending ? [manifest.pending] : [])];
  const out: string[] = [];
  for (const s of segs) {
    const archived = s.archiveFile ? path.join(dir, s.archiveFile) : undefined;
    if (archived && fs.existsSync(archived)) out.push(archived);
    else {
      const plain = path.join(dir, s.file);
      if (fs.existsSync(plain)) out.push(plain);
    }
  }
  return out;
}

/** 会话的全部真源文件：已封存段（按顺序）+ 活动段。 */
export function sessionLogPaths(id: string, dir: string = SESSIONS_DIR): string[] {
  const out = sealedSegmentPaths(id, dir);
  const active = sessionActivePath(id, dir);
  if (fs.existsSync(active)) out.push(active);
  return out;
}

/** 会话在磁盘上的总字节数（含封存段 + 活动段 + manifest；台账不计入真源大小）。 */
export function sessionDiskBytes(id: string, dir: string = SESSIONS_DIR): number {
  let total = 0;
  for (const file of sessionLogPaths(id, dir)) {
    try {
      total += fs.statSync(file).size;
    } catch {
      /* 文件刚被移走：忽略 */
    }
  }
  const manifest = sessionManifestPath(id, dir);
  try {
    total += fs.statSync(manifest).size;
  } catch {
    /* ignore */
  }
  return total;
}

/** 给定文件算 sha256（封存时算一次；.gz 归档按解压后的原始字节算）。 */
export function fileSha256(file: string): string {
  const data = file.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(file)) : fs.readFileSync(file);
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** 把封存段移入冷归档：原文件 gzip 到 sessions/archive/<id>/，manifest 记 archiveFile。 */
export function archiveSealedSegments(
  id: string,
  dir: string = SESSIONS_DIR,
): { archived: number; bytesBefore: number; bytesAfter: number } {
  const manifest = readManifest(id, dir);
  if (!manifest) return { archived: 0, bytesBefore: 0, bytesAfter: 0 };
  const archiveDir = path.join(dir, "archive", id);
  fs.mkdirSync(archiveDir, { recursive: true });
  let archived = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  for (const seg of manifest.segments) {
    if (seg.archived && seg.archiveFile && fs.existsSync(path.join(dir, seg.archiveFile))) continue;
    const plain = path.join(dir, seg.file);
    if (!fs.existsSync(plain)) continue;
    const raw = fs.readFileSync(plain);
    const gz = zlib.gzipSync(raw);
    const gzName = `${seg.file}.gz`;
    fs.writeFileSync(path.join(archiveDir, gzName), gz);
    fs.rmSync(plain, { force: true });
    // archiveFile 相对 SESSIONS_DIR，方便 manifest 迁移
    seg.archived = true;
    seg.archiveFile = path.join("archive", id, gzName);
    bytesBefore += raw.length;
    bytesAfter += gz.length;
    archived++;
  }
  manifest.updatedAt = new Date().toISOString();
  writeManifest(manifest, dir);
  return { archived, bytesBefore, bytesAfter };
}

/** 把活动段重命名为封存段；返回封存文件名。 */
export function sealActiveFile(id: string, segmentId: number, dir: string = SESSIONS_DIR): string {
  const active = sessionActivePath(id, dir);
  const name = segmentFileName(id, segmentId);
  const target = path.join(dir, name);
  if (!fs.existsSync(active)) throw new Error(`无法封段：活动文件不存在 ${active}`);
  if (fs.existsSync(target)) throw new Error(`无法封段：目标已存在 ${target}`);
  fs.renameSync(active, target);
  return name;
}

/** 严格读取事件行：坏 JSON/缺 type 直接报错，绝不静默丢行（真源损坏必须显式）。 */
export function readEventLinesStrict(file: string): Array<Record<string, unknown>> {
  const raw = file.endsWith(".gz")
    ? zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")
    : fs.readFileSync(file, "utf8");
  const out: Array<Record<string, unknown>> = [];
  let lineNo = 0;
  for (const line of raw.split("\n")) {
    lineNo++;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`日志行损坏：${path.basename(file)} 第 ${lineNo} 行不是合法 JSON`);
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
      throw new Error(`日志行损坏：${path.basename(file)} 第 ${lineNo} 行缺少 type`);
    }
    out.push(parsed as Record<string, unknown>);
  }
  return out;
}

/** 纯事件文件读取（封存段/活动段通用；.gz 直接解压）。 */
export function readEventLines(file: string): Array<Record<string, unknown>> {
  const raw = file.endsWith(".gz")
    ? zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")
    : fs.readFileSync(file, "utf8");
  const out: Array<Record<string, unknown>> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.type === "string") out.push(parsed);
    } catch {
      /* 坏行跳过；load 时由调用方决定是否报错 */
    }
  }
  return out;
}
