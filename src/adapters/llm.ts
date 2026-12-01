/**
 * 模型适配器：DeepSeek 的 Anthropic Messages 端点。
 *
 * 为什么用 /v1/messages 而不是 /v1/chat/completions：
 * DSH 的形态就是 anthropic_messages（模型列表里写着 system_prompt_update: "in-history"），
 * 工具调用与 tool_result 都是 content block，跟 loop 内部的结构一一对应，转换层最薄。
 *
 * 这个文件只干一件事：把内部 Message[] 翻译成 API 的 messages，再把 SSE 拼回 Block[]。
 * 它不认识 turn、step、工具执行——那些都是 loop 的事。
 */

import type { Block, Llm, LlmRequest, LlmResponse, Message } from "../domain/index.ts";
import type { LlmErrorFields, LlmFailureCode } from "../core/retry.ts";

/**
 * 把 provider 的错误翻译成**失败码**（core 只认码，不认 HTTP）。
 *
 * 分类表照官方 `llm-deepseek/src/transport.ts` 的形状：
 *   401/403/auth → AUTH；402/quota → QUOTA；429/rate_limit → RATE_LIMIT；
 *   上下文超限文本 → CONTEXT_WINDOW_EXCEEDED；400/413/invalid_request → INVALID_REQUEST；
 *   408 → TIMEOUT；5xx / api_error / overloaded_error → SERVER；其余 → UNKNOWN。
 *
 * 为什么必须区分：`AUTH` 重试一百次也不会变成对的；`INVALID_REQUEST` 重试只会让用户多等；
 * 而 `SERVER`/`RATE_LIMIT` 等一会儿大概率就好。**把这两类混成一个布尔值是最糟的选择。**
 */
function classifyFailure(status: number | undefined, type: string, message: string): LlmFailureCode {
  const detail = `${type} ${message}`;
  if (status === 401 || status === 403 || type === "authentication_error" || type === "permission_error") {
    return "AUTH";
  }
  if (status === 402 || isQuotaDetail(detail)) return "QUOTA";
  if (status === 429 || type === "rate_limit_error") return "RATE_LIMIT";
  if (isContextOverflowDetail(detail)) return "CONTEXT_WINDOW_EXCEEDED";
  if (status === 400 || status === 413 || type === "invalid_request_error") return "INVALID_REQUEST";
  if (status === 408 || type === "timeout_error") return "TIMEOUT";
  if (status !== undefined && status >= 500) return "SERVER";
  if (type === "api_error" || type === "overloaded_error" || type === "server_error") return "SERVER";
  // 没有状态码（流中断等）按服务端问题处理（官方同）；其它 4xx 保留为 UNKNOWN（不可重试）
  return status === undefined ? "SERVER" : "UNKNOWN";
}

/** 额度耗尽（而不是瞬时限流）的措辞。 */
function isQuotaDetail(detail: string): boolean {
  return (
    /insufficient[\s_-]+(?:quota|balance|credits?)/i.test(detail) ||
    /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)/i.test(detail) ||
    /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)/i.test(detail) ||
    /\bout[\s_-]+of[\s_-]+(?:credits?|budget)/i.test(detail)
  );
}

/** 上下文超限的措辞（各家 provider 不一样，宁可窄一点）。 */
function isContextOverflowDetail(detail: string): boolean {
  return (
    /context[\s_-]?(?:length|window)[\s_-]?(?:exceed|overflow|limit)/i.test(detail) ||
    /\b(?:request|prompt|input|messages?)\s+(?:is\s+)?too\s+(?:large|long)\s+for\s+(?:this|the)\s+model/i.test(
      detail,
    )
  );
}

/** 构造一个带失败码的 Error（适配器唯一的出口形状）。 */
function llmFailure(
  message: string,
  code: LlmFailureCode,
  fields: Omit<LlmErrorFields, "code"> = {},
): Error {
  const err = new Error(message) as Error & LlmErrorFields;
  err.name = "LlmFailure";
  err.code = code;
  if (fields.status !== undefined) err.status = fields.status;
  if (fields.retryAfterMs !== undefined) err.retryAfterMs = fields.retryAfterMs;
  if (fields.shouldRetry !== undefined) err.shouldRetry = fields.shouldRetry;
  return err;
}

/** 解析 `Retry-After`：秒数或 HTTP 日期。 */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const text = header.trim();
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(text);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

/** `x-should-retry`：服务器直接说要不要重试（非标准头，但"服务器说了算"值得尊重）。 */
function parseShouldRetry(header: string | null): boolean | undefined {
  if (header === null) return undefined;
  const text = header.trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  return undefined;
}

/** 从错误响应体里尽量读出 `error.type` / `error.message`。 */
function parseErrorBody(body: string): { type: string; message: string } {
  try {
    const parsed = JSON.parse(body) as { error?: { type?: unknown; message?: unknown } };
    const type = typeof parsed.error?.type === "string" ? parsed.error.type : "";
    const message = typeof parsed.error?.message === "string" ? parsed.error.message : "";
    return { type, message };
  } catch {
    return { type: "", message: body.slice(0, 300) };
  }
}

/**
 * 把 HTTP 失败变成带失败码的 Error。
 *
 * 分类放在适配器而不是 core：只有这里知道 503 和 400 的区别；
 * 换 provider 时也只有这个文件要改，循环那层不需要认识 HTTP。
 */
function httpFailure(res: Response, body: string): Error {
  const { type, message } = parseErrorBody(body);
  const code = classifyFailure(res.status, type, message || body);
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
  const shouldRetry = parseShouldRetry(res.headers.get("x-should-retry"));
  return llmFailure(`HTTP ${res.status} ${res.statusText}（${code}）— ${body.slice(0, 600)}`, code, {
    status: res.status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(shouldRetry !== undefined ? { shouldRetry } : {}),
  });
}

/** 把流式 `error` 事件变成带失败码的 Error。 */
function streamFailure(evt: Record<string, unknown>): Error {
  const e = (evt.error ?? {}) as { message?: string; type?: string };
  const type = e.type ?? "unknown";
  const message = e.message ?? JSON.stringify(evt).slice(0, 300);
  const code = classifyFailure(undefined, type, message);
  return llmFailure(`上游错误（${type} / ${code}）：${message}`, code);
}

export interface DeepSeekConfig {
  baseUrl: string;
  apiKey: string;
  /** 附件读取器：把图片元数据变成 base64（字节在附件存储里，不进日志） */
  attachments?: ImageResolver;
  /** 空闲超时（毫秒）：多久没收到任何数据就放弃这次请求；0/未设 = 不超时。 */
  idleTimeoutMs?: number;
}

/** 只读接口：满足它的对象可以是 AttachmentStore（适配器不依赖 disk 细节）。 */
export interface ImageResolver {
  toBase64(meta: ImageMeta): string;
}

/** API 硬限制：单张图片 base64 ≤ 5MB；单请求媒体（图 + PDF）≤ 100。 */
const API_IMAGE_MAX_BASE64_BYTES = 5 * 1024 * 1024;
const API_MAX_MEDIA_PER_REQUEST = 100;

/**
 * 把内部 Message[] 翻成 API 的 messages，并**顺手把 system 消息提出来**。
 *
 * 为什么要提：loop 里没有 system 字段，它是历史第 0 号节点的一条消息。
 * 但 Anthropic 协议要求 system 在请求顶层 —— 这个转换是**适配器的职责**，
 * 不是 loop 的职责。这就是"in-history"落到代码里的样子。
 */
interface MediaCounter {
  count: number;
}

/** 图片元数据 → Anthropic 的 image block（base64 在**请求时**才读盘）。 */
function toApiImage(meta: ImageMeta, resolveImage?: ImageResolver): Record<string, unknown> {
  if (!resolveImage) {
    throw llmFailure("这个部署没有配置附件存储，无法发送图片", "INVALID_REQUEST");
  }
  const data = resolveImage.toBase64(meta);
  if (data.length > API_IMAGE_MAX_BASE64_BYTES) {
    throw llmFailure(
      `单张图片 base64 后超过 API 上限（${data.length} > ${API_IMAGE_MAX_BASE64_BYTES} 字节）`,
      "INVALID_REQUEST",
    );
  }
  return { type: "image", source: { type: "base64", media_type: meta.mediaType, data } };
}

/**
 * tool_result 的 content：有图片时是 `[text, image…]`（Anthropic 允许数组），
 * 没图片时保持字符串（兼容旧形状、也省 token）。
 */
function toolResultContent(
  block: { content: string; images?: ImageMeta[] },
  resolveImage: ImageResolver | undefined,
  mediaCounter: MediaCounter,
): unknown {
  if (!block.images || block.images.length === 0) return block.content;
  const parts: unknown[] = [];
  if (block.content.trim()) parts.push({ type: "text", text: block.content });
  for (const image of block.images) {
    mediaCounter.count++;
    if (mediaCounter.count > API_MAX_MEDIA_PER_REQUEST) {
      throw llmFailure(
        `单次请求的图片/媒体数量超过 API 上限（${API_MAX_MEDIA_PER_REQUEST} 张）`,
        "INVALID_REQUEST",
      );
    }
    parts.push(toApiImage(image, resolveImage));
  }
  return parts;
}

function splitApiMessages(
  messages: Message[],
  resolveImage?: ImageResolver,
): { system: string; messages: unknown[] } {
  const mediaCounter: MediaCounter = { count: 0 };
  const systemParts: string[] = [];
  const out: unknown[] = [];
  // Anthropic 要求 tool_result 包在 user 消息里，且可连续多条；
  // 投影出来的是 role:"tool" 的独立消息，所以这里要把连续的它们合并成一个 user。
  let pendingToolResults: unknown[] = [];

  /**
   * 追加一条消息，并把**相邻的 user 消息合并成一条**。
   *
   * 为什么必须合并：运行时上下文是每次请求临时拼的一条 user 消息，
   * 如果它前面正好是工具结果（也会被包成 user 消息），就会出现"两条连续 user"。
   * 实测这个端点接受，但别的 provider 不一定；Claude Code 更是专门用一轮 smoosh
   * 把提醒塞进上一条 tool_result 的 content 里来保证形状。合并是这里最小的正确做法。
   * （顺序保持：tool_result 块在前、提醒文本在后。）
   */
  const push = (message: unknown): void => {
    const last = out[out.length - 1] as { role?: string; content?: unknown[] } | undefined;
    const next = message as { role?: string; content?: unknown[] };
    if (last?.role === "user" && next.role === "user") {
      last.content = [...(last.content ?? []), ...(next.content ?? [])];
      return;
    }
    out.push(message);
  };

  const flushTools = () => {
    if (pendingToolResults.length === 0) return;
    push({ role: "user", content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const m of messages) {
    if (m.role === "system") {
      const t = m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n\n");
      if (t.trim()) systemParts.push(t);
      continue;
    }

    if (m.role === "tool") {
      for (const b of m.content) {
        if (b.type !== "tool-result") continue;
        const toolContent = toolResultContent(b, resolveImage, mediaCounter);
        pendingToolResults.push({
          type: "tool_result",
          tool_use_id: b.toolCallId,
          content: toolContent,
          ...(b.isError ? { is_error: true } : {}),
        });
      }
      continue;
    }

    flushTools();
    const content = m.content
      .map((b) => {
        switch (b.type) {
          case "text":
            return { type: "text", text: b.text };
          case "tool-call":
            return { type: "tool_use", id: b.id, name: b.name, input: b.input };
          case "tool-result":
            return {
              type: "tool_result",
              tool_use_id: b.toolCallId,
              content: toolResultContent(b, resolveImage, mediaCounter),
              ...(b.isError ? { is_error: true } : {}),
            };
          case "image": {
            const image = toApiImage(b.image, resolveImage);
            mediaCounter.count++;
            if (mediaCounter.count > API_MAX_MEDIA_PER_REQUEST) {
              throw llmFailure(
                `单次请求的图片/媒体数量超过 API 上限（${API_MAX_MEDIA_PER_REQUEST} 张）`,
                "INVALID_REQUEST",
              );
            }
            return image;
          }
        }
      })
      .filter(Boolean);
    if (content.length > 0) push({ role: m.role, content });
  }

  flushTools();
  return { system: systemParts.join("\n\n"), messages: out };
}

function toApiTools(tools: LlmRequest["tools"]) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));
}

/** SSE 逐帧解析。 */
async function* sse(res: Response): AsyncGenerator<Record<string, unknown>> {
  if (!res.body) throw new Error("响应没有 body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of raw.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          yield JSON.parse(data) as Record<string, unknown>;
        } catch {
          // 忽略坏帧
        }
      }
    }
  }
}

interface OpenBlock {
  type: string;
  id?: string;
  name?: string;
  text: string;
  json: string;
}

/** 解析结果的形状：参数对象 + 可能的解析失败。 */
export interface ParsedToolArgs {
  input: Record<string, unknown>;
  inputError?: { message: string; raw: string };
}

/**
 * 把模型吐出的参数 JSON 解析成对象。
 *
 * **不吞错**是这里的重点。原来 `catch { input = {} }` 会把"JSON 坏了"伪装成
 * "参数是空的"，于是一路走到校验器那里报"缺少必填参数"——**理由错了**，
 * 模型会去补一个并不缺的参数，而真正该做的是重新发一次完整 JSON。
 *
 * 对照官方：DSH 把坏 JSON **原样保留成字符串**（`batch.ts` 的 `parseArguments`：
 * *preserving malformed JSON as text*），交给工具边界去诊断；Claude Code 则单列一类
 * `InputValidationError: JSON parse failed`，并提示 *Retry with valid JSON*。
 * 我们选后者：**两类错误给两条路**，因为修法不同。
 */
export function parseToolArgs(raw: string): ParsedToolArgs {
  const text = raw.trim();
  // 无参数工具：模型给的就是空
  if (text === "") return { input: {} };

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { input: {}, inputError: { message: (err as Error).message, raw: text } };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      input: {},
      inputError: { message: `参数必须是 JSON 对象，实际解析成 ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`, raw: text },
    };
  }
  return { input: value as Record<string, unknown> };
}

export class DeepSeekLlm implements Llm {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  private readonly attachments?: ImageResolver;

  /** 空闲超时（毫秒）：多久没收到任何数据就放弃；0 = 关闭。 */
  private readonly idleTimeoutMs: number;

  constructor(cfg: DeepSeekConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.apiKey = cfg.apiKey;
    this.attachments = cfg.attachments;
    this.idleTimeoutMs = Math.max(0, cfg.idleTimeoutMs ?? 0);
  }

  /** 不带工具的纯文本补全。压缩摘要走这条路。 */
  async complete(opts: { model: string; system: string; messages: Message[]; maxTokens: number }): Promise<string> {
    const res = await this.stream(
      {
        model: opts.model,
        maxTokens: opts.maxTokens,
        temperature: 0.2,
        messages: [
          { role: "system", content: [{ type: "text", text: opts.system }] },
          ...opts.messages,
        ],
        tools: [],
      },
      () => {
        /* 摘要不流式展示 */
      },
    );
    return res.blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("\n")
      .trim();
  }

  /**
   * 发一次请求并读完流。
   *
   * 外面这层只干一件事：**空闲超时**。里面那层 `#streamOnce` 是原来的解析逻辑。
   *
   * 为什么必须在这里分而不是用 `AbortSignal.timeout` 一把梭：
   *   - 总时长上限会把"正常的长回答"也砍掉（生成本来就可能跑几分钟）；
   *   - 真正要防的是"一个字节都不再来了"，所以计时器在**每个数据块**上重置；
   *   - 取消和超时是两件事：取消 = ABORTED（不重试），超时 = TIMEOUT（可重试）。
   *     `classifyLlmFailure` 会把 AbortError 一律当成"已取消"，所以超时必须由这里
   *     自己记一笔、换成带 `TIMEOUT` 码的错误，否则"模型卡住"会被误报成"用户取消"。
   */
  async stream(req: LlmRequest, onDelta: (text: string) => void): Promise<LlmResponse> {
    const idleMs = this.idleTimeoutMs;
    if (!(idleMs > 0)) return this.#streamOnce(req, onDelta, req.signal);

    const ctrl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, idleMs);
    };
    const link = (): void => {
      ctrl.abort(req.signal?.reason);
    };
    if (req.signal?.aborted) link();
    else req.signal?.addEventListener("abort", link, { once: true });
    bump();
    try {
      return await this.#streamOnce(req, onDelta, ctrl.signal, bump);
    } catch (err) {
      if (timedOut) {
        throw llmFailure(
          `模型请求空闲超时：${idleMs}ms 内没有收到任何数据，已放弃本次请求（可重试）`,
          "TIMEOUT",
        );
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      req.signal?.removeEventListener("abort", link);
    }
  }

  async #streamOnce(
    req: LlmRequest,
    onDelta: (text: string) => void,
    signal: AbortSignal | undefined,
    onProgress?: () => void,
  ): Promise<LlmResponse> {
    const { system, messages } = splitApiMessages(req.messages, this.attachments);
    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        authorization: `Bearer ${this.apiKey}`,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens,
        temperature: req.temperature,
        system,
        messages,
        tools: toApiTools(req.tools),
        stream: true,
      }),
      signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw httpFailure(res, body);
    }
    if (!res.body) {
      // 官方把"没有响应体"也归到 EMPTY_RESPONSE：这次尝试没产生任何可用的东西，重试是安全的
      throw llmFailure("DeepSeek Messages 返回了空响应体", "EMPTY_RESPONSE", { status: res.status });
    }

    const open = new Map<number, OpenBlock>();
    const order: number[] = [];
    let stopReason = "end_turn";
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

    /** 把 provider 的三个输入字段合成"请求总规模"。 */
    const applyInput = (u: Record<string, number> | undefined, cumulative: boolean) => {
      if (!u) return;
      const uncached = u.input_tokens;
      const cacheWrite = u.cache_creation_input_tokens;
      const cacheRead = u.cache_read_input_tokens;
      if (uncached === undefined && cacheWrite === undefined && cacheRead === undefined) return;

      const next = {
        input: (uncached ?? 0) + (cacheWrite ?? 0) + (cacheRead ?? 0),
        cacheRead: cacheRead ?? 0,
        cacheWrite: cacheWrite ?? 0,
      };
      // message_start 给初值；message_delta 给的是累计值，直接覆盖
      usage.input = cumulative ? next.input : usage.input + next.input;
      usage.cacheRead = next.cacheRead;
      usage.cacheWrite = next.cacheWrite;
    };

    for await (const evt of sse(res)) {
      onProgress?.();
      const type = evt.type as string | undefined;
      switch (type) {
        case "message_start": {
          const u = (evt.message as { usage?: Record<string, number> } | undefined)?.usage;
          applyInput(u, false);
          if (u?.output_tokens !== undefined) usage.output = u.output_tokens;
          break;
        }
        case "content_block_start": {
          const idx = evt.index as number;
          const cb = evt.content_block as Record<string, unknown>;
          open.set(idx, {
            type: cb.type as string,
            id: cb.id as string | undefined,
            name: cb.name as string | undefined,
            text: (cb.text as string | undefined) ?? "",
            json: "",
          });
          order.push(idx);
          break;
        }
        case "content_block_delta": {
          const idx = evt.index as number;
          const blk = open.get(idx);
          if (!blk) break;
          const d = evt.delta as Record<string, unknown>;
          if (d.type === "text_delta") {
            const t = (d.text as string) ?? "";
            blk.text += t;
            if (t) onDelta(t);
          } else if (d.type === "input_json_delta") {
            blk.json += (d.partial_json as string) ?? "";
          }
          // thinking_delta 先丢掉：它不进 Block[]，也不该混进上下文
          break;
        }
        case "message_delta": {
          const d = evt.delta as { stop_reason?: string } | undefined;
          if (d?.stop_reason) stopReason = d.stop_reason;
          // message_delta 的 usage 是本次请求的累计值（含缓存字段），直接覆盖
          const u = evt.usage as Record<string, number> | undefined;
          applyInput(u, true);
          if (u?.output_tokens !== undefined) usage.output = u.output_tokens;
          break;
        }
        case "error": {
          throw streamFailure(evt);
        }
        default:
          break;
      }
    }

    const blocks: Block[] = [];
    for (const idx of order) {
      const b = open.get(idx);
      if (!b) continue;
      if (b.type === "text") {
        if (b.text.trim()) blocks.push({ type: "text", text: b.text });
      } else if (b.type === "tool_use") {
        const parsed = parseToolArgs(b.json);
        blocks.push({
          type: "tool-call",
          id: b.id ?? `call_${idx}`,
          name: b.name ?? "",
          input: parsed.input,
          ...(parsed.inputError ? { inputError: parsed.inputError } : {}),
        });
      }
    }

    // ── 上下文窗口超限：单列一类，不重试（归压缩子系统）──
    if (stopReason === "model_context_window_exceeded") {
      throw llmFailure("请求超过模型上下文窗口（model_context_window_exceeded）", "CONTEXT_WINDOW_EXCEEDED");
    }

    // ── 空回复：正常结束但零内容块 ──
    //
    // 这是对照官方补上的一类失败。官方的一等失败码 `EMPTY_RESPONSE`：
    // provider 偶尔会吐出"completed stop + 零内容"的退化响应。
    // 如果我们把它当成功，循环会 append 一条空 assistant 消息然后**静默收轮** ——
    // 模型没说话、用户什么也没看到、日志里还留一条空消息。这是比报错糟得多的结果。
    //
    // 为什么**排除 max_tokens**：那是"被截断"，交给循环的 max-tokens 分支处理（补 tool_result 再收轮），
    // 不是"provider 抽风"，重试也不会变好。
    if (blocks.length === 0 && stopReason !== "max_tokens") {
      throw llmFailure(`模型正常结束但返回了零内容块（stop_reason=${stopReason}）`, "EMPTY_RESPONSE");
    }

    return { blocks, usage, stopReason };
  }
}
