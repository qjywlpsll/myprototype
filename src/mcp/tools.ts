/**
 * 把 MCP 服务器变成我们的普通工具（1.3 的"适配层"）。
 *
 * 三件事：**翻译 schema**、**包成 Tool**、**整理结果**。
 *
 * ============================================================================
 * 一、为什么外部 schema 不能直接进注册表
 * ============================================================================
 *
 * 我们的 `inputSchema` 是刻意收窄的子集（`domain/tool.ts`），而且 `ToolRegistry.add()`
 * 会做元校验：**未知关键字直接拒绝**（`$ref`/`format`/`default`/`minimum`…）。
 * MCP 服务器可能写任意 JSON Schema —— 于是这里必须有一道**翻译**：
 *
 *   - 认识的关键字保留（type/properties/required/enum/items/oneOf/description）；
 *   - 不认识的**丢掉**，但语义不能变：比如 `type` 缺失或类型不认识时，
 *     保留节点但**不写 type**（我们的校验器遇到没有 type 的节点会跳过类型检查，
 *     于是"服务器自己校验"这条语义被保住）；
 *   - `additionalProperties` 统一成 `true`：外部工具的入参是**服务器**说了算，
 *     我们把未知参数拦掉只会制造假拒绝；
 *   - 根节点不是 object、或有 `$ref` 这类无法内联的引用 → **这个工具跳过并报出来**
 *     （不能注册一个注定失败的调用口）。
 *
 * ============================================================================
 * 二、命名与风险
 * ============================================================================
 *
 * 名字用 `mcp__<服务器>__<工具>`：一眼看出"这是外部进程提供的"，也避免和我们自己的
 * `web_search` 撞名。风险等级默认 `exec`（外部工具**能干什么完全由服务器决定**），
 * 可以在 config 里按服务器改成 `read`/`write`/`net`。
 */

import { McpClient, type McpCallResult, type McpHandshake, type McpServerConfig, type McpToolInfo } from "./client.ts";
import { Breaker } from "../core/breaker.ts";
import type { Emit, InputSchema, InputSchemaNode, JsonType, Risk, Tool, ToolOutcome } from "../domain/index.ts";

const KNOWN_TYPES: Record<string, JsonType> = {
  object: "object",
  array: "array",
  string: "string",
  integer: "integer",
  number: "number",
  boolean: "boolean",
  null: "null",
};

/** "任意值"的字段：外部 schema 里表达不了的类型，降级成"六种类型都能过"的 oneOf。 */
const anyValueSchema = (description?: string): InputSchemaNode => ({
  ...(description ? { description } : {}),
  oneOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "null" },
    { type: "array" },
    { type: "object", additionalProperties: true },
  ],
});

/** 名字里只保留字母数字下划线连字符；其余替换掉。 */
export function slug(value: string): string {
  const s = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "unnamed";
}

export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp__${slug(serverName)}__${slug(toolName)}`;
}

/**
 * 把 MCP 的任意 JSON Schema 翻译成我们的子集。
 *
 * 失败（根不是 object / 无法内联的引用）时返回原因，调用方据此**跳过该工具**。
 */
export function sanitizeInputSchema(
  raw: unknown,
  path = "inputSchema",
): { ok: true; schema: InputSchema } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: `${path} 不是对象` };
  const root = sanitizeNode(raw, path);
  if (!root) return { ok: false, reason: `${path} 里有无法表示的根节点（可能是 $ref/anyOf）` };
  if (root.type !== "object") {
    return { ok: false, reason: `${path} 的根必须是 type:"object"（当前是 ${String(root.type ?? "未声明")}）` };
  }
  const schema: InputSchema = {
    ...root,
    type: "object",
    // 外部工具的参数由服务器负责校验；我们拦未知参数只会制造假拒绝
    additionalProperties: true,
  };
  return { ok: true, schema };
}

function sanitizeNode(node: unknown, path: string): InputSchemaNode | undefined {
  if (!isRecord(node)) return undefined;

  const out: InputSchemaNode = {};
  const description = typeof node.description === "string" ? node.description.trim() : "";
  if (description) out.description = description.slice(0, 500);

  // type：字符串直接用；数组形式取第一个已知的（MCP 里常见 ["string","null"]）
  const rawType = node.type;
  let type: JsonType | undefined;
  if (typeof rawType === "string") type = KNOWN_TYPES[rawType];
  else if (Array.isArray(rawType)) {
    for (const candidate of rawType) {
      if (typeof candidate === "string" && KNOWN_TYPES[candidate] && candidate !== "null") {
        type = KNOWN_TYPES[candidate];
        break;
      }
    }
  }
  if (type) out.type = type;

  // enum：只留标量
  if (Array.isArray(node.enum)) {
    const values = node.enum.filter(
      (v): v is string | number | boolean | null =>
        v === null || ["string", "number", "boolean"].includes(typeof v),
    );
    if (values.length > 0) out.enum = values;
  }

  // properties / required：递归翻译
  if (isRecord(node.properties)) {
    const properties: Record<string, InputSchemaNode> = {};
    for (const [key, child] of Object.entries(node.properties)) {
      const sanitized = sanitizeNode(child, `${path}.${key}`);
      if (sanitized) properties[key] = sanitized;
      else properties[key] = { description: "（这个参数的 schema 无法表示，按服务器要求传）" };
    }
    out.properties = properties;
    if (Array.isArray(node.required)) {
      const required = node.required.filter((k): k is string => typeof k === "string" && k in properties);
      if (required.length > 0) out.required = required;
    }
  }

  // items
  if (node.items !== undefined) {
    const items = sanitizeNode(node.items, `${path}[]`);
    if (items) out.items = items;
  }

  // oneOf：只有"本节点没有 type"时才能表达（我们的元校验这么要求）
  if (Array.isArray(node.oneOf) && out.type === undefined) {
    const branches: InputSchemaNode[] = [];
    for (const [i, branch] of node.oneOf.entries()) {
      const sanitized = sanitizeNode(branch, `${path}.oneOf[${i}]`);
      if (!sanitized) {
        branches.length = 0;
        break;
      }
      branches.push(sanitized);
    }
    if (branches.length >= 2) out.oneOf = branches;
  }

  // 有 properties 却没写 type：按 object 处理
  if (out.type === undefined && out.properties !== undefined) out.type = "object";

  // object 节点必须显式写 additionalProperties（我们的元校验要求）
  if (out.type === "object") out.additionalProperties = true;

  // 类型不明（anyOf / $ref / 没写 type）：降级成"任意值"。
  // **不能留一个没有 type 的节点** —— 我们的元校验要求每个节点都有类型。
  if (out.type === undefined) {
    if (out.properties !== undefined) {
      out.type = "object";
      out.additionalProperties = true;
    } else if (out.items !== undefined) {
      out.type = "array";
    } else if (out.enum !== undefined) {
      // 只从 enum 里能推断出类型
      const kinds = new Set(out.enum.map((v) => (v === null ? "null" : typeof v)));
      const kind = kinds.size === 1 ? [...kinds][0] : undefined;
      if (kind === "string" || kind === "number" || kind === "boolean" || kind === "null") out.type = kind;
      else return anyValueSchema(out.description);
    } else {
      return anyValueSchema(out.description);
    }
  }

  // 我们不认识的关键字（$schema/format/default/anyOf/…）根本没被复制进来 —— 这就是翻译
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** MCP 的 content[] → 给模型看的文本。 */
/** MCP 返回的图片块（base64 原文；只在内存里过一下，**不进日志**）。 */
export interface McpImagePart {
  mimeType: string;
  data: string;
}

/** 把 MCP 结果拆成"文本 / 图片 / 其它"三堆（图片交给附件存储）。 */
export function splitCallResult(result: McpCallResult): {
  texts: string[];
  images: McpImagePart[];
  others: string[];
} {
  const texts: string[] = [];
  const images: McpImagePart[] = [];
  const others: string[] = [];
  for (const block of result.content ?? []) {
    switch (block.type) {
      case "text":
        texts.push(String((block as { text?: unknown }).text ?? ""));
        break;
      case "image": {
        const b = block as { mimeType?: string; data?: string };
        if (typeof b.data === "string" && b.data.length > 0) {
          images.push({ mimeType: b.mimeType ?? "image/png", data: b.data });
        } else {
          others.push("[图片块没有 data]");
        }
        break;
      }
      case "resource": {
        const r = (block as { resource?: { uri?: string; mimeType?: string; text?: string } }).resource;
        others.push(`[资源 ${r?.uri ?? "?"} mimeType=${r?.mimeType ?? "?"}]${r?.text ? `\n${r.text}` : ""}`);
        break;
      }
      default:
        others.push(`[${block.type} 内容块（未解析）]`);
    }
  }
  return { texts, images, others };
}

/**
 * 渲染 MCP 结果文本。
 * `imageLabel`：没有附件存储时是占位符（明确说"没解析"），有存储时是"已作为图像内容附上"。
 */
export function renderCallResult(
  serverName: string,
  toolName: string,
  result: McpCallResult,
  imageLabel?: (image: McpImagePart, index: number) => string,
): string {
  const { texts, images, others } = splitCallResult(result);
  const parts: string[] = [...texts, ...others];
  for (const [index, image] of images.entries()) {
    parts.push(
      imageLabel
        ? imageLabel(image, index)
        : `[图片 mimeType=${image.mimeType}，base64 ${image.data.length} 字符 —— 当前不解析图片]`,
    );
  }
  if (parts.length === 0) {
    parts.push(result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : "（这个工具没有返回内容）");
  }
  let body = parts.join("\n\n");
  if (body.length > MAX_MCP_RESULT_CHARS) {
    body =
      `${body.slice(0, MAX_MCP_RESULT_CHARS)}\n\n` +
      `（结果被截断：原长 ${body.length} 字符，只保留前 ${MAX_MCP_RESULT_CHARS} 字符。需要更多就换更精确的参数。）`;
  }
  return `【MCP ${serverName} / ${toolName}】\n${body}`;
}

/** 兼容旧调用方：不带附件存储时，图片写成占位符（明确"没解析"）。 */
export function formatCallResult(serverName: string, toolName: string, result: McpCallResult): string {
  return renderCallResult(serverName, toolName, result);
}

/** 单次 MCP 工具结果的最大字符数（Claude Code 是 100k，我们上下文只有 60k，所以收紧到 30k）。 */
export const MAX_MCP_RESULT_CHARS = 30_000;

/** 允许的风险等级（和 domain 的 Risk 保持一致）。 */
const KNOWN_RISKS: readonly Risk[] = ["read", "write", "exec", "net"];

export interface McpToolOptions {
  client: McpClient;
  serverName: string;
  info: McpToolInfo;
  /** 风险等级：由服务器配置决定（默认 exec） */
  risk: Risk;
  timeoutMs?: number;
  emit?: Emit;
  /** 附件存储：MCP 返回的图片块存进去，作为图像内容发给模型（浏览器截图） */
  attachments?: McpImageSink;
  /**
   * 服务器级熔断器：**同一个服务器的所有工具共用一份**。
   *
   * 为什么按服务器而不是按工具：服务器挂了是所有工具一起挂；
   * 按工具计数会让"每个工具各自失败 2 次都不打开"，等于没熔断。
   */
  breaker?: Breaker;
}

/** 附件存储的最小接口（不依赖 adapters 实现细节）。 */
export interface McpImageSink {
  saveBase64(data: string, options?: { source?: string }): {
    id: string;
    mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    bytes: number;
    width: number;
    height: number;
    source?: string;
  };
}

/** 把一个 MCP 工具信息包成我们的 `Tool`；schema 无法翻译时返回 undefined。 */
export function createMcpTool(opts: McpToolOptions): { tool?: Tool; reason?: string } {
  const sanitized = sanitizeInputSchema(opts.info.inputSchema);
  if (!sanitized.ok) {
    return { reason: `${opts.serverName}/${opts.info.name}：${sanitized.reason}` };
  }
  const rawName = opts.info.name;
  const name = mcpToolName(opts.serverName, rawName);
  const description =
    `${(opts.info.description ?? "").trim() || "一个外部工具"}（来自 MCP 服务器「${opts.serverName}」）`.slice(0, 1200);

  const tool: Tool = {
    name,
    description,
    inputSchema: sanitized.schema,
    risk: opts.risk,
    // 外部工具做了什么我们不知道：默认独占（不可并发）
    isConcurrencySafe: () => false,
    async run(input, ctx): Promise<ToolOutcome> {
      const started = Date.now();
      // 熔断闸门：服务器已经连续失败到阈值，就别再等一次 30s 超时了
      if (opts.breaker && !opts.breaker.canPass()) {
        const snap = opts.breaker.snapshot();
        opts.emit?.("breaker/rejected", { ...snap, server: opts.serverName, tool: rawName });
        return {
          content:
            `错误：MCP 服务器「${opts.serverName}」已熔断（连续 ${snap.failures} 次调用失败），` +
            `约 ${Math.ceil(snap.remainingMs / 1000)} 秒后才允许重试。这次**没有再发请求**。\n` +
            `不要重复调用这个服务器的工具；先换别的手段，或告诉用户检查服务器。`,
          isError: true,
        };
      }
      const breakerWasOpen = opts.breaker ? opts.breaker.state() !== "closed" : false;
      try {
        const result = await opts.client.callTool(rawName, input, {
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        // 传输成功就算"服务器活着"——工具自己报 isError 是业务错误，不算服务器坏
        opts.breaker?.recordSuccess();
        if (breakerWasOpen) opts.emit?.("breaker/closed", opts.breaker?.snapshot() ?? {});
        opts.emit?.("mcp/call", {
          server: opts.serverName,
          tool: rawName,
          ms: Date.now() - started,
          isError: result?.isError === true,
        });
        const callResult = result ?? { content: [] };
        const { images } = splitCallResult(callResult);
        const saved: ReturnType<McpImageSink["saveBase64"]>[] = [];
        const notes: string[] = [];
        if (opts.attachments && images.length > 0) {
          for (const image of images) {
            try {
              saved.push(opts.attachments.saveBase64(image.data, { source: `tool:${opts.serverName}/${rawName}` }));
            } catch (err) {
              notes.push(
                `[图片存储失败：${err instanceof Error ? err.message : String(err)}]`,
              );
            }
          }
        }
        const content = renderCallResult(
          opts.serverName,
          rawName,
          callResult,
          opts.attachments
            ? (image, index) =>
                saved[index]
                  ? `[图片已作为图像内容附上：${saved[index]!.mediaType} ${saved[index]!.width}×${saved[index]!.height}]`
                  : `[图片未能存储 —— 只能看到这个说明]`
            : undefined,
        );
        return {
          content: [content, ...notes].join("\n"),
          ...(saved.length > 0 ? { images: saved } : {}),
          ...(callResult.isError === true ? { isError: true } : {}),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const stderr = opts.client.stderr;
        opts.emit?.("mcp/error", { server: opts.serverName, tool: rawName, ms: Date.now() - started, message });
        // 只有"传输层/超时/服务器崩溃"才计数；参数错、工具自己报的 isError 不在这里
        opts.breaker?.recordFailure();
        const snap = opts.breaker?.snapshot();
        if (snap) {
          opts.emit?.("breaker/failure", { ...snap, server: opts.serverName, tool: rawName, message });
          if (snap.state === "open") opts.emit?.("breaker/open", { ...snap, server: opts.serverName });
        }
        return {
          content:
            `错误：调用 MCP 工具失败（${opts.serverName}/${rawName}）—— ${message}\n` +
            (stderr.length > 0 ? `服务器最后几行输出：\n${stderr.slice(-5).join("\n")}\n` : "") +
            `如果服务器已经退出，重试同一个调用没有意义；换一个工具，或告诉用户检查配置。`,
          isError: true,
        };
      }
    },
  };
  return { tool };
}

/**
 * 按需目录（进"持久指令前言"，不进系统提示词）。
 *
 * 抄 DSH 的形状：**每个工具一行**，`原始名: 摘要第一行`，摘要按
 * `catalogDescriptionMaxLength`（默认 160）截断 —— 目录只负责"被发现"，
 * 完整定义等模型调 load_tools 才进请求。
 */
export function formatMcpCatalog(serverName: string, infos: readonly McpToolInfo[], maxDescLen = 160): string {
  if (infos.length === 0) return "";
  const lines = infos.map((info) => {
    const first = (info.description ?? "").trim().split(/\r?\n/)[0] ?? "";
    const summary = first.length > maxDescLen ? `${first.slice(0, Math.max(0, maxDescLen - 1))}…` : first;
    return summary ? `- ${info.name}：${summary}` : `- ${info.name}`;
  });
  return (
    `## MCP 服务器 ${serverName}（按需加载）\n` +
    `这个服务器的工具**没有**直接列在工具表里。要用哪个，先调用 \`mcp__${slug(serverName)}__load_tools\` 加载：\n` +
    lines.join("\n")
  );
}

export interface McpLoaderOptions {
  serverName: string;
  client: McpClient;
  infos: McpToolInfo[];
  risk: Risk;
  timeoutMs?: number;
  maxDescLen?: number;
  emit?: Emit;
  /** 注册进**当前 agent** 的工具表；冲突时返回原因（不抛，免得把流程带崩） */
  register(tool: Tool): { ok: true } | { ok: false; reason: string };
  /** 当前已加载的工具名（返回"已经加载过"用） */
  loaded(): readonly string[];
  /** 按需加载出来的工具也要挂同一个服务器级熔断器 */
  breaker?: Breaker;
}

/** 按需加载器：`mcp__<server>__load_tools`。 */
export function createMcpLoaderTool(opts: McpLoaderOptions): Tool {
  const prefix = `mcp__${slug(opts.serverName)}__`;
  const byName = new Map(opts.infos.map((info) => [info.name, info]));
  return {
    name: `${prefix}load_tools`,
    description:
      `加载 MCP 服务器「${opts.serverName}」的工具（工具表里只有目录，没有完整定义）。` +
      `传服务器原始工具名（也可以用 ${prefix}xxx 全名）。加载只对当前 agent 生效，下一个请求起可用。`,
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tools: {
          type: "array",
          description: "要加载的工具名（服务器原始名）",
          items: { type: "string", description: "工具名" },
        },
      },
      required: ["tools"],
    },
    async run(input): Promise<ToolOutcome> {
      const requested = Array.isArray(input.tools) ? input.tools.map((v) => String(v).trim()).filter(Boolean) : [];
      if (requested.length === 0) {
        return {
          content: `错误：tools 不能为空。可加载的有：${[...byName.keys()].join(", ") || "（这个服务器没有工具）"}`,
          isError: true,
        };
      }
      const loadedNow = new Set(opts.loaded());
      const added: string[] = [];
      const already: string[] = [];
      const unknown: string[] = [];
      const failed: string[] = [];
      for (const raw of requested) {
        const name = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
        const info = byName.get(name);
        if (!info) {
          unknown.push(raw);
          continue;
        }
        if (loadedNow.has(`${prefix}${name}`)) {
          already.push(name);
          continue;
        }
        const { tool, reason } = createMcpTool({
          client: opts.client,
          serverName: opts.serverName,
          info,
          risk: opts.risk,
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts.emit ? { emit: opts.emit } : {}),
          ...(opts.breaker ? { breaker: opts.breaker } : {}),
        });
        if (!tool) {
          failed.push(`${name}（${reason ?? "schema 无法翻译"}）`);
          continue;
        }
        const result = opts.register(tool);
        if (result.ok) added.push(name);
        else failed.push(`${name}（${result.reason}）`);
      }
      opts.emit?.("mcp/load", { server: opts.serverName, added: added.length, already: already.length, unknown: unknown.length });
      const lines: string[] = [];
      if (added.length > 0) lines.push(`已加载（下一个请求起可用）：${added.join(", ")}`);
      if (already.length > 0) lines.push(`已经加载过：${already.join(", ")}`);
      if (failed.length > 0) lines.push(`加载失败：${failed.join(", ")}`);
      if (unknown.length > 0) {
        lines.push(`不认识：${unknown.join(", ")}（可加载的有：${[...byName.keys()].join(", ") || "无"}）`);
      }
      return {
        content: lines.join("\n"),
        ...(added.length === 0 && already.length === 0 ? { isError: true } : {}),
      };
    },
  };
}

export interface McpServerSummary {
  name: string;
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  /** `on-demand` = 工具没进工具表，目录在 preamble 里 */
  mode?: "eager" | "on-demand";
  tools: string[];
}

export interface McpAttachResult {
  tools: Tool[];
  clients: McpClient[];
  servers: McpServerSummary[];
  failures: Array<{ name: string; reason: string }>;
  /**
   * `toolLoading: on-demand` 的服务器：不产出工具，只给"目录"和"加载器素材"。
   * 加载器工具要注册进**具体 agent 的注册表**，所以由装配层（baseTools）创建。
   */
  pendingLoaders: McpPendingLoader[];
}

export interface McpPendingLoader {
  serverName: string;
  client: McpClient;
  infos: McpToolInfo[];
  risk: Risk;
  timeoutMs?: number;
  catalogDescriptionMaxLength: number;
  breaker?: Breaker;
}

/**
 * 连接一批 MCP 服务器并产出工具。
 *
 * **一个服务器挂了不影响别的**：失败记进 `failures`，装配层打印出来继续跑。
 */
export async function attachMcpTools(
  servers: Record<string, McpServerConfig> | undefined,
  opts: {
    emit?: Emit;
    attachments?: McpImageSink;
    /** 服务器级熔断（缺省关闭）：同一个服务器的连续失败共享一份计数 */
    breaker?: { failureThreshold: number; cooldownMs: number };
  } = {},
): Promise<McpAttachResult> {
  const out: McpAttachResult = { tools: [], clients: [], servers: [], failures: [], pendingLoaders: [] };
  if (!servers) return out;
  const seenToolNames = new Set<string>();

  // 配置写错（没有 command、风险等级写错）也要**报出来**，不能静默当成"没配置"
  const all = Object.entries(servers).filter(([, cfg]) => cfg && !cfg.disabled);
  const entries: Array<[string, McpServerConfig]> = [];
  for (const [name, cfg] of all) {
    if (typeof cfg.command !== "string" || !cfg.command.trim()) {
      out.failures.push({ name, reason: "配置缺少 command（不知道要启动什么）" });
      continue;
    }
    if (cfg.risk !== undefined && !KNOWN_RISKS.includes(cfg.risk)) {
      out.failures.push({ name, reason: `风险等级 "${String(cfg.risk)}" 不合法（只能是 ${KNOWN_RISKS.join(" / ")}）` });
      continue;
    }
    entries.push([name, cfg]);
  }
  const settled = await Promise.all(
    entries.map(async ([name, cfg]) => {
      const client = new McpClient(name, cfg);
      try {
        const handshake = await client.start();
        const infos = await client.listTools();
        return { name, cfg, client, handshake, infos };
      } catch (err) {
        await client.close().catch(() => {});
        return { name, cfg, client, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  for (const item of settled) {
    if ("error" in item && item.error) {
      out.failures.push({ name: item.name, reason: item.error });
      opts.emit?.("mcp/fail", { server: item.name, reason: item.error });
      continue;
    }
    const { name, cfg, client } = item as {
      name: string;
      cfg: McpServerConfig;
      client: McpClient;
      handshake: { serverInfo?: { name?: string; version?: string }; protocolVersion?: string };
      infos: McpToolInfo[];
    };
    const handshake = (item as { handshake?: McpHandshake }).handshake ?? {};
    // 每个服务器一份熔断器：服务器挂了是它所有工具一起挂，按工具计数等于没熔断
    const breaker = opts.breaker
      ? new Breaker({
          name: `mcp:${name}`,
          failureThreshold: opts.breaker.failureThreshold,
          cooldownMs: opts.breaker.cooldownMs,
        })
      : undefined;
    // 版本：降级或未知都记一条，但不拒绝连接（基础形状多年未变）
    if (handshake.requestedVersion && handshake.protocolVersion && handshake.requestedVersion !== handshake.protocolVersion) {
      opts.emit?.("mcp/version", {
        server: name,
        requested: handshake.requestedVersion,
        returned: handshake.protocolVersion,
        kind: "fallback",
      });
    }
    if (handshake.unknownProtocolVersion) {
      opts.emit?.("mcp/version", { server: name, returned: handshake.protocolVersion, kind: "unknown" });
    }
    // **按能力分支，不按版本号**：没声明 tools 能力的服务器 = 空工具集
    const hasToolsCapability = handshake.capabilities?.tools !== undefined;
    const infos = hasToolsCapability ? ((item as { infos?: McpToolInfo[] }).infos ?? []) : [];
    if (!hasToolsCapability) {
      opts.emit?.("mcp/connect", { server: name, tools: 0, protocolVersion: handshake.protocolVersion, reason: "服务器没有声明 tools 能力" });
    }
    out.clients.push(client);

    if (cfg.toolLoading === "on-demand") {
      out.pendingLoaders.push({
        serverName: name,
        client,
        infos,
        risk: cfg.risk ?? "exec",
        ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
        catalogDescriptionMaxLength: cfg.catalogDescriptionMaxLength ?? 160,
        ...(breaker ? { breaker } : {}),
      });
      out.servers.push({
        name,
        ...(handshake.serverInfo ? { serverInfo: handshake.serverInfo } : {}),
        ...(handshake.protocolVersion ? { protocolVersion: handshake.protocolVersion } : {}),
        mode: "on-demand",
        tools: infos.map((i) => i.name),
      });
      opts.emit?.("mcp/connect", { server: name, tools: 0, onDemand: infos.length, protocolVersion: handshake.protocolVersion });
      continue;
    }

    const names: string[] = [];
    for (const info of infos) {
      const { tool, reason } = createMcpTool({
        client,
        serverName: name,
        info,
        risk: cfg.risk ?? "exec",
        ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
        ...(opts.emit ? { emit: opts.emit } : {}),
        ...(opts.attachments ? { attachments: opts.attachments } : {}),
        ...(breaker ? { breaker } : {}),
      });
      if (!tool) {
        out.failures.push({ name: `${name}/${info.name}`, reason: reason ?? "无法注册" });
        continue;
      }
      // 名字冲突（两个服务器 slug 后同名 / 服务器把同一工具列两次）：
      // 跳过并报出来。**不能让注册表抛异常把整个装配带崩**。
      if (seenToolNames.has(tool.name)) {
        out.failures.push({ name: `${name}/${info.name}`, reason: `工具名冲突（${tool.name} 已被占用），已跳过` });
        continue;
      }
      seenToolNames.add(tool.name);
      out.tools.push(tool);
      names.push(tool.name);
    }
    out.servers.push({
      name,
      ...(handshake.serverInfo ? { serverInfo: handshake.serverInfo } : {}),
      ...(handshake.protocolVersion ? { protocolVersion: handshake.protocolVersion } : {}),
      tools: names,
    });
    opts.emit?.("mcp/connect", {
      server: name,
      tools: names.length,
      protocolVersion: handshake.protocolVersion,
      serverName: handshake.serverInfo?.name,
    });
  }
  return out;
}
