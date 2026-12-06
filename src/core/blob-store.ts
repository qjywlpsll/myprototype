/**
 * 大对象外置存储：tool/result 正文超过阈值时，日志只留引用+预览，全文进 blob。
 *
 * 目的：日志真源不被大工具输出撑爆；投影时再按引用读回全文，模型仍能看到完整结果。
 * 零依赖：内容寻址 `blobs/<sha256 前 32 位>`，写时 tmp+rename，幂等。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT, SESSIONS_DIR } from "./paths.ts";

/** 默认超过 32KB 的 tool/result 正文外置。 */
export const BLOB_THRESHOLD_CHARS = Number(process.env.HARNESS_BLOB_THRESHOLD ?? 32 * 1024);

export interface BlobRef {
  id: string;
  bytes: number;
  previewChars: number;
}

function blobDir(): string {
  return path.join(path.dirname(SESSIONS_DIR), "blobs");
}

export function saveBlob(content: string): BlobRef {
  const id = crypto.createHash("sha256").update(content).digest("hex").slice(0, 32);
  const dir = blobDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id);
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  }
  return { id, bytes: Buffer.byteLength(content, "utf8"), previewChars: Math.min(1200, content.length) };
}

export function readBlob(id: string): string | undefined {
  try {
    return fs.readFileSync(path.join(blobDir(), id), "utf8");
  } catch {
    return undefined;
  }
}

export function blobPath(id: string): string {
  return path.join(blobDir(), id);
}

export const BLOB_ROOT = path.join(PROJECT_ROOT, "blobs");
