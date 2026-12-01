/**
 * 图片附件（1.7）：**先落盘、再引用**，请求时投影成 base64。
 *
 * ============================================================================
 * 一、为什么不在日志里存 base64
 * ============================================================================
 *
 * 两家官方（DSH 的 `attachment`、Claude Code 的 `imageStore`）都是这个套路：
 * **字节存磁盘、日志里只存不可变引用（摘要/格式/尺寸）**，发请求时才投影成 base64。
 * 理由很硬：
 *   - 日志是唯一真源，但真源不该是几 MB 的二进制（append-only 文件会被撑爆、diff 无法读）；
 *   - 同一张图在历史里出现多次时，字节只存一份（按 sha256 去重）；
 *   - 恢复会话时校验"磁盘上的对象 == 日志里的引用"，对不上就**明确失败**（DSH 的读时校验）。
 *
 * ============================================================================
 * 二、限额（对齐 Claude Code 的 API 限制 / DSH 的准入策略）
 * ============================================================================
 *
 *   - 编码后 base64 ≤ 5MB（API 硬限制）→ 原始字节按 3/4 折算，上限 3.75MB；
 *   - 单边 ≤ 2000px（Claude 客户端上限；API 内部对 >1568 会自己缩，但我们不缩，
 *     所以比 API 更保守一点，避免"看起来能发、实际被拒"）；
 *   - 只接受 PNG / JPEG / GIF / WebP（光栅图），**按魔数判定**，不信任扩展名；
 *   - 单条消息最多 20 张（DSH 的数字）。
 *
 * 我们**不做缩放**（没有 sharp 之类的依赖）：超限就**明确拒绝并告诉用户怎么处理**。
 * 这是和官方的已知差距，写在 README 已知边界里。
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ImageMediaType, ImageMeta } from "../domain/index.ts";

export type { ImageMediaType, ImageMeta };

/** 图片相关的错误码（对齐 DSH 的稳定错误码思路）。 */
export type ImageErrorCode =
  | "IMAGE_UNSUPPORTED_FORMAT"
  | "IMAGE_TOO_LARGE"
  | "IMAGE_DIMENSION_TOO_LARGE"
  | "IMAGE_CORRUPT"
  | "IMAGE_NOT_FOUND";

export class ImageError extends Error {
  readonly code: ImageErrorCode;
  constructor(code: ImageErrorCode, message: string) {
    super(message);
    this.name = "ImageError";
    this.code = code;
  }
}

const EXT: Record<ImageMediaType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** 按**魔数**判断格式（不信任扩展名 / 声明的 media_type）。 */
export function detectImageMediaType(bytes: Buffer): ImageMediaType | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return "image/gif";
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return undefined;
}

/** 解析像素尺寸（纯手写，零依赖；解析不出来返回 undefined）。 */
export function readImageDimensions(bytes: Buffer, mediaType: ImageMediaType): { width: number; height: number } | undefined {
  switch (mediaType) {
    case "image/png": {
      // IHDR 在固定位置：8 字节签名 + 4 长度 + 4 "IHDR" + 宽(4) + 高(4)
      if (bytes.length < 24) return undefined;
      if (bytes.subarray(12, 16).toString("ascii") !== "IHDR") return undefined;
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    case "image/gif": {
      if (bytes.length < 10) return undefined;
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    }
    case "image/jpeg": {
      // 扫 SOFn 段（C0-C3, C5-C7, C9-CB, CD-CF）：段内是高(2) 宽(2)
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = bytes[offset + 1]!;
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof) {
          const height = bytes.readUInt16BE(offset + 5);
          const width = bytes.readUInt16BE(offset + 7);
          return width > 0 && height > 0 ? { width, height } : undefined;
        }
        if (length < 2) return undefined;
        offset += 2 + length;
      }
      return undefined;
    }
    case "image/webp": {
      // RIFF 之后是 "WEBP" + chunk fourCC
      if (bytes.length < 30) return undefined;
      const chunk = bytes.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X") {
        // 24-bit little-endian (canvas width-1, height-1)
        const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
        const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
        return { width, height };
      }
      if (chunk === "VP8 ") {
        // lossy：帧头 3 字节起始码 9d 01 2a，随后 16-bit 宽高（低 14 位）
        const start = 20;
        if (bytes[start] !== 0x9d || bytes[start + 1] !== 0x01 || bytes[start + 2] !== 0x2a) return undefined;
        return { width: bytes.readUInt16LE(start + 3) & 0x3fff, height: bytes.readUInt16LE(start + 5) & 0x3fff };
      }
      if (chunk === "VP8L") {
        if (bytes[20] !== 0x2f) return undefined;
        const bits = bytes.readUInt32LE(21);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
      }
      return undefined;
    }
  }
}

export interface AttachmentStoreOptions {
  /** 存储目录（默认 `<cwd>/sessions/attachments`，gitignored） */
  dir: string;
  /** 原始字节上限（默认 3.75MB：base64 之后约 5MB，正好是 API 硬限制） */
  maxBytes?: number;
  /** 单边像素上限（默认 2000） */
  maxDimension?: number;
}

/**
 * 图片附件存储：内容寻址（sha256）、去重、读时校验。
 */
export class AttachmentStore {
  readonly dir: string;
  private readonly maxBytes: number;
  private readonly maxDimension: number;
  /** 进程内元数据缓存：id → meta（读盘时仍需校验字节） */
  private readonly known = new Map<string, ImageMeta>();

  constructor(opts: AttachmentStoreOptions) {
    this.dir = opts.dir;
    this.maxBytes = opts.maxBytes ?? Math.floor((5 * 1024 * 1024 * 3) / 4);
    this.maxDimension = opts.maxDimension ?? 2000;
  }

  /** 校验 + 落盘 + 去重。失败抛 `ImageError`（带稳定码）。 */
  save(bytes: Buffer, options: { source?: string } = {}): ImageMeta {
    const mediaType = detectImageMediaType(bytes);
    if (!mediaType) {
      throw new ImageError(
        "IMAGE_UNSUPPORTED_FORMAT",
        "不支持的图片格式（只接受 PNG / JPEG / GIF / WebP；按文件魔数判断，改扩展名没用）",
      );
    }
    if (bytes.length > this.maxBytes) {
      throw new ImageError(
        "IMAGE_TOO_LARGE",
        `图片太大（${bytes.length} 字节 > ${this.maxBytes}）。我们不做缩放 —— 请先缩小图片再附加。`,
      );
    }
    const dimensions = readImageDimensions(bytes, mediaType);
    if (!dimensions) {
      throw new ImageError("IMAGE_CORRUPT", "图片头解析不出尺寸，可能已损坏");
    }
    const { width, height } = dimensions;
    if (width <= 0 || height <= 0) throw new ImageError("IMAGE_CORRUPT", `图片尺寸非法：${width}×${height}`);
    if (width > this.maxDimension || height > this.maxDimension) {
      throw new ImageError(
        "IMAGE_DIMENSION_TOO_LARGE",
        `图片尺寸太大（${width}×${height}，单边上限 ${this.maxDimension}）。我们不做缩放 —— 请先缩小图片再附加。`,
      );
    }

    const id = createHash("sha256").update(bytes).digest("hex");
    const file = this.pathFor(id, mediaType);
    const meta: ImageMeta = {
      id,
      mediaType,
      bytes: bytes.length,
      width,
      height,
      ...(options.source ? { source: options.source } : {}),
    };
    this.known.set(id, meta);
    if (fs.existsSync(file)) return meta; // 去重：同一份字节只存一次
    fs.mkdirSync(this.dir, { recursive: true });
    // 先写临时文件再 rename：不会留下半个对象
    const tmp = path.join(this.dir, `.tmp-${id}-${process.pid}`);
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, file);
    return meta;
  }

  /** 读回字节，并**校验长度与摘要**（对齐 DSH 的读时校验）。 */
  load(meta: Pick<ImageMeta, "id" | "mediaType" | "bytes">): Buffer {
    const file = this.pathFor(meta.id, meta.mediaType);
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(file);
    } catch {
      throw new ImageError("IMAGE_NOT_FOUND", `附件已丢失（${meta.id.slice(0, 12)}…），磁盘上找不到对象`);
    }
    if (bytes.length !== meta.bytes) {
      throw new ImageError("IMAGE_CORRUPT", `附件长度不符（日志 ${meta.bytes} / 磁盘 ${bytes.length}），可能被替换`);
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== meta.id) throw new ImageError("IMAGE_CORRUPT", "附件内容与日志里的摘要不符，可能被替换");
    return bytes;
  }

  /** 转成 data URL 用的 base64（不写日志）。 */
  toBase64(meta: Pick<ImageMeta, "id" | "mediaType" | "bytes">): string {
    return this.load(meta).toString("base64");
  }

  /** 已存在（磁盘上有对象）？ */
  has(meta: Pick<ImageMeta, "id" | "mediaType">): boolean {
    return fs.existsSync(this.pathFor(meta.id, meta.mediaType));
  }

  meta(id: string): ImageMeta | undefined {
    return this.known.get(id);
  }

  /**
   * 从一段 base64（Web 上传 / 粘贴）存成附件。
   * 输入可能带 `data:image/png;base64,` 前缀。
   */
  saveBase64(data: string, options: { source?: string } = {}): ImageMeta {
    const clean = data.replace(/^data:[^;]+;base64,/, "");
    let bytes: Buffer;
    try {
      bytes = Buffer.from(clean, "base64");
    } catch {
      throw new ImageError("IMAGE_CORRUPT", "base64 解码失败");
    }
    if (bytes.length === 0) throw new ImageError("IMAGE_CORRUPT", "图片内容为空");
    return this.save(bytes, options);
  }

  private pathFor(id: string, mediaType: ImageMediaType): string {
    const ext = EXT[mediaType] ?? "bin";
    return path.join(this.dir, `${id}.${ext}`);
  }
}
