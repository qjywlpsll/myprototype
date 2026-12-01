/**
 * web 能力的**传输层**：把 DeepSeek 的两个接口包成两个函数。
 *
 * 为什么这层不叫"工具"：工具负责 schema/审批/裁剪/呈现，这层只负责
 * "怎么问、怎么解读、失败怎么分类"。分开之后，工具测试可以用一个本地 HTTP 服务器
 * 假扮 DeepSeek，不需要联网。
 *
 *  | 能力 | 接口 | 返回 | 为什么这么做 |
 *  |---|---|---|---|
 *  | 抓取 | `POST {origin}/v1/tools/fetch` `{url}` | `{content: "<Markdown>"}` | 页面转换在服务端做：我们不需要 DOM、不需要 turndown、不碰反爬；**私有/本机地址由服务端拒绝（实测 403）** |
 *  | 搜索 | `POST {原模型端点}/v1/messages` + 服务端工具 `web_search_20250305` | `server_tool_use` / `web_search_tool_result` 块 | 这是官方（Claude Code）的形状：把**服务端搜索**挂进一次辅助请求，只把标题和链接带回来 |
 *
 * 两条都**不解析 HTML**、不执行 JS、不跟随重定向：前者由服务方负责，后者根本没有页面。
 */

export type WebApiCode =
  | "WEB_DENIED"
  | "WEB_CREDENTIAL"
  | "WEB_BALANCE"
  | "WEB_RATE_LIMIT"
  | "WEB_NOT_FOUND"
  | "WEB_UPSTREAM"
  | "WEB_TIMEOUT"
  | "WEB_NETWORK"
  | "WEB_BAD_RESPONSE";

export class WebApiError extends Error {
  readonly code: WebApiCode;
  readonly status?: number;
  constructor(code: WebApiCode, message: string, status?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "WebApiError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** 抓取/搜索 API 的路径前缀（在模型端点的同源下）。 */
export const WEB_TOOLS_PATH = "/v1/tools";

export function toolsBaseUrl(modelBaseUrl: string): string {
  return `${new URL(modelBaseUrl).origin}${WEB_TOOLS_PATH}`;
}

/** 把 `signal` 与外层超时并起来（Node 的 AbortSignal.any 够用）。 */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function classify(status: number): WebApiCode {
  if (status === 401) return "WEB_CREDENTIAL";
  if (status === 402) return "WEB_BALANCE";
  if (status === 403) return "WEB_DENIED";
  if (status === 404) return "WEB_NOT_FOUND";
  if (status === 429) return "WEB_RATE_LIMIT";
  if (status >= 500) return "WEB_UPSTREAM";
  return "WEB_BAD_RESPONSE";
}

/** 错误信息里带上服务端的原话（对我们排障有用，对模型也有信息量）。 */
async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string; code?: string } };
    const msg = parsed.error?.message ?? parsed.error?.code;
    if (msg) return msg;
  } catch {
    /* 不是 JSON，就当纯文本 */
  }
  return text.slice(0, 300);
}

function transportError(err: unknown): WebApiError {
  if (err instanceof WebApiError) return err;
  const name = (err as { name?: string } | undefined)?.name;
  const message = err instanceof Error ? err.message : String(err);
  if (name === "TimeoutError" || name === "AbortError") {
    return new WebApiError("WEB_TIMEOUT", `请求超时或被取消（${name}）`, undefined, err);
  }
  return new WebApiError("WEB_NETWORK", `网络错误：${message}`, undefined, err);
}

// ─────────────────────── 抓取：服务端把网页转成 Markdown ───────────────────────

export interface FetchedPage {
  content: string;
  /** 请求的 URL（服务端不回报重定向后的最终 URL） */
  url: string;
}

export async function fetchPage(opts: {
  /** 模型端点（只取它的 origin） */
  modelBaseUrl: string;
  apiKey: string;
  url: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<FetchedPage> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let res: Response;
  try {
    res = await fetch(`${toolsBaseUrl(opts.modelBaseUrl)}/fetch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify({ url: opts.url }),
      signal: withTimeout(opts.signal, timeoutMs),
    });
  } catch (err) {
    throw transportError(err);
  }

  if (!res.ok) {
    const detail = await readError(res);
    throw new WebApiError(classify(res.status), `抓取失败（HTTP ${res.status}）：${detail}`, res.status);
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    throw new WebApiError("WEB_BAD_RESPONSE", "抓取服务返回的不是 JSON", res.status, err);
  }
  const content = (parsed as { content?: unknown } | null)?.content;
  if (typeof content !== "string") {
    throw new WebApiError("WEB_BAD_RESPONSE", "抓取服务的响应里没有 content 字段", res.status);
  }
  return { content, url: opts.url };
}

// ─────────────────────── 搜索：借一次辅助请求跑服务端搜索 ───────────────────────

export interface SearchSource {
  title: string;
  url: string;
  /** 发布时间（`page_age`，可能没有） */
  date?: string;
  snippet?: string;
}

export interface ServerSearchOutcome {
  sources: SearchSource[];
  /** 服务端实际执行了几次搜索（`server_tool_use` 的块数） */
  searches: number;
  /** 服务端模型自带的回答正文（**不交给主模型**：那是它自己的话，不是来源） */
  text: string;
}

interface ContentBlock {
  type?: string;
  name?: string;
  content?: unknown;
  text?: string;
}

function asResult(entry: unknown): SearchSource | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const r = entry as Record<string, unknown>;
  const url = typeof r.url === "string" ? r.url : "";
  if (!url) return undefined;
  const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : url;
  const date = typeof r.page_age === "string" ? r.page_age : undefined;
  const snippet =
    typeof r.snippet === "string" && r.snippet.trim()
      ? r.snippet.trim()
      : typeof r.cited_text === "string" && r.cited_text.trim()
        ? r.cited_text.trim()
        : undefined;
  return { title, url, ...(date ? { date } : {}), ...(snippet ? { snippet } : {}) };
}

/**
 * 发一次辅助请求，让服务端去搜。
 *
 * 服务端的返回是"块序列"：`server_tool_use`（发起搜索）→ `web_search_tool_result`
 * （结果条目）→ 可能夹着 `text`。我们只收**结果条目**，丢掉服务端模型自己的回答
 * ——那一段既不是来源、也不可信（DSH 的 DeepSeek 搜索提供方同样"不使用提供方文本"）。
 */
export async function serverSearch(opts: {
  /** 完整 messages 端点，例如 `https://api.deepseek.com/anthropic/v1/messages` */
  messagesUrl: string;
  apiKey: string;
  model: string;
  queries: string[];
  maxUses: number;
  maxTokens?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ServerSearchOutcome> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const prompt =
    `用 web_search 工具搜索下列内容，然后只回一个词：done。\n` +
    opts.queries.map((q, i) => `${i + 1}. ${q}`).join("\n");

  let res: Response;
  try {
    res = await fetch(opts.messagesUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": opts.apiKey,
        authorization: `Bearer ${opts.apiKey}`,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: opts.model,
        max_tokens: opts.maxTokens ?? 1024,
        messages: [{ role: "user", content: prompt }],
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: opts.maxUses }],
        stream: false,
      }),
      signal: withTimeout(opts.signal, timeoutMs),
    });
  } catch (err) {
    throw transportError(err);
  }

  if (!res.ok) {
    const detail = await readError(res);
    throw new WebApiError(classify(res.status), `搜索失败（HTTP ${res.status}）：${detail}`, res.status);
  }

  let parsed: { content?: ContentBlock[] };
  try {
    parsed = (await res.json()) as { content?: ContentBlock[] };
  } catch (err) {
    throw new WebApiError("WEB_BAD_RESPONSE", "搜索响应不是 JSON", res.status, err);
  }

  let searches = 0;
  let text = "";
  const sources: SearchSource[] = [];
  const seen = new Set<string>();

  for (const block of Array.isArray(parsed.content) ? parsed.content : []) {
    if (block?.type === "server_tool_use" && block.name === "web_search") {
      searches++;
      continue;
    }
    if (block?.type === "text" && typeof block.text === "string") {
      text += block.text;
      continue;
    }
    if (block?.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
    for (const entry of block.content) {
      const result = asResult(entry);
      if (!result || seen.has(result.url)) continue;
      seen.add(result.url);
      sources.push(result);
    }
  }

  return { sources, searches, text };
}
