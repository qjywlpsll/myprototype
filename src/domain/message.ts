/** 消息与内容块：整个系统最短的公共词汇。 */

/** 支持的光栅图片格式（对齐两家官方：PNG / JPEG / GIF / WebP）。 */
export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/**
 * 图片附件的**元数据**（进日志、进消息块，**不含字节**）。
 *
 * 为什么日志里只放引用：日志是 append-only 的 jsonl，几 MB 的 base64 会把文件和 diff 撑爆；
 * 字节存在附件目录里（内容寻址、按 sha256 去重），发请求时才投影成 base64。
 * 这就是 DSH 的 `ImageAttachmentRef` / Claude Code `imageStore` 的同一个思路。
 */
export interface ImageMeta {
  /** 内容 sha256（存储文件名 + 去重键） */
  id: string;
  mediaType: ImageMediaType;
  /** 原始字节数 */
  bytes: number;
  /** 像素尺寸（0 = 没解析出来） */
  width: number;
  height: number;
  /** 来源（文件路径 / tool:browser / clipboard），只做展示 */
  source?: string;
}

export type Block =
  | { type: "text"; text: string }
  | {
      type: "tool-call";
      id: string;
      name: string;
      input: Record<string, unknown>;
      /**
       * 模型给的参数**没能变成对象**时的原始错误（JSON 损坏 / 解析出来不是对象）。
       *
       * 为什么要有这个字段：解析失败被塞成 `{}` 以后，校验器会报"缺少必填参数"——
       * **理由错了**。模型据此会去补参数，而真正该做的是重新发一次完整 JSON。
       * 两类错误的修法不同，所以不能混成一条。
       */
      inputError?: { message: string; raw: string };
    }
  | {
      type: "tool-result";
      toolCallId: string;
      content: string;
      isError?: boolean;
      /** 工具返回的图片（元数据；字节在附件存储里） */
      images?: ImageMeta[];
    }
  /** 用户消息里的图片（浏览器截图、read_file 读到的图也走这里进历史） */
  | { type: "image"; image: ImageMeta };

export type Role = "system" | "user" | "assistant" | "tool";

export interface Message {
  role: Role;
  content: Block[];
}
