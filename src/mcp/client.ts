/**
 * MCP 客户端（1.3）：把外部 MCP 服务器接成我们的普通工具。
 *
 * ============================================================================
 * 一、为什么"MCP 客户端"值得单独做一节
 * ============================================================================
 *
 * 这一节验证的不是"能不能连上"，而是**工具与循环解耦**：
 * 循环只认识 `tool-call`，工具从哪来、在哪执行、是本地函数还是别的进程 —— 它一概不知道。
 * MCP 服务器跑在**另一个进程**里（stdio 管道），我们把它包成 `Tool`，注册进同一个注册表，
 * 模型就"多了几个工具"。如果这一步不需要碰 loop.ts，那"解耦"就不是口号。
 *
 * ============================================================================
 * 二、传输：stdio + 一行一个 JSON（JSON-RPC 2.0）
 * ============================================================================
 *
 *   initialize（握手，报 protocolVersion / capabilities / clientInfo）
 *   → notifications/initialized
 *   → tools/list（可能有 nextCursor 分页）
 *   → tools/call（结果 content[] 里是 text / image / resource 块）
 *   → 取消：notifications/cancelled { requestId }
 *
 * 我们刻意只做 **stdio**：零依赖、可测（测试里起一个假服务器脚本就行）、
 * 也覆盖了 `npx @xxx/mcp-server` 这类最常见形态。HTTP/SSE 传输留到需要时再说。
 *
 * ============================================================================
 * 三、三条必须守住的边界
 * ============================================================================
 *
 * 1. **外来的 inputSchema 不能直接进注册表**：我们的 schema 是"子集 + 元校验会拒绝未知关键字"，
 *    而 MCP 服务器会写 `$schema`/`format`/`anyOf`/`default`…（见 `mcp/tools.ts` 的 sanitize）。
 * 2. **外部工具的输出是数据**：结果里保留原文，但外面包一句"这是外部工具返回的内容"。
 * 3. **失败必须分类且不悬挂**：服务器崩了、调用超时、请求被取消 —— 三种都要变成
 *    `isError` 的工具结果（而不是异常或永久等待）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { scrubEnv } from "../adapters/env.ts";
import type { Risk } from "../domain/index.ts";

/** 一个 MCP 服务器的配置（写在 config.json 的 `mcpServers` 里）。 */
export interface McpServerConfig {
  /** 可执行命令，例如 `node`、`npx`、绝对路径 */
  command: string;
  args?: string[];
  /** 额外环境变量（会叠加在 process.env 上） */
  env?: Record<string, string>;
  cwd?: string;
  /** 这些工具的风险等级（默认 `exec`：只读策略会拒绝、ask 策略会审批） */
  risk?: Risk;
  /** 单次请求超时（毫秒），默认 30000 */
  timeoutMs?: number;
  /** 是否禁用（便于临时关掉一个服务器） */
  disabled?: boolean;
  /** 是否经由 shell 启动（Windows 上跑 `npx.cmd` 这类包装时需要） */
  shell?: boolean;
  /** 协议版本尝试顺序（默认从新到旧）；一般不用改，新协议出来时加在最前面即可 */
  protocolVersions?: string[];
  /**
   * 要**从继承环境里剔除**的前缀（DSH 给 Playwright 提供方清掉 `PLAYWRIGHT_MCP_*`：
   * 否则父进程里一个同名变量就能悄悄替换掉配置里的启动参数）。
   */
  stripEnvPrefixes?: string[];
  /** 工具加载方式：`eager` 直接进工具表；`on-demand` 只给目录 + 加载器（抄 DSH） */
  toolLoading?: "eager" | "on-demand";
  /** 按需目录里每条摘要的最大字符数 */
  catalogDescriptionMaxLength?: number;
}

/**
 * 我们支持的协议版本（**从新到旧**）。
 *
 * 为什么是一个列表而不是一个常量：MCP 会往前走，而服务器未必跟得上。
 * 客户端报最新的，被拒就退回上一个 —— 这是"协议版本会更新"的第一层答案。
 * 第二层是**按能力而不是按版本号分支**（见 `handshake.capabilities`）：
 * 版本只是兼容信封，功能开关在 capabilities 里。未知的新版本也不拒绝连接，
 * 只记一条警告 —— 因为基础的 `tools/list`/`tools/call` 形状很多年没变。
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

/** 子进程环境清洗：实现搬到了 `adapters/env.ts`（LSP 也要用）；这里保留导出。 */
export { scrubEnv } from "../adapters/env.ts";

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data?: string; mimeType?: string }
  | { type: "resource"; resource?: { uri?: string; mimeType?: string; text?: string } }
  | { type: string; [k: string]: unknown };

export interface McpCallResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpHandshake {
  /** 服务器回的版本 */
  protocolVersion?: string;
  /** 我们请求的版本（和上面不同 = 服务器降/升级了） */
  requestedVersion?: string;
  /** 服务器声明的能力（**按能力分支，不按版本号**） */
  capabilities?: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
  /** 服务器回的版本不在我们认识的列表里（仍然连，只警告） */
  unknownProtocolVersion?: boolean;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * 一个 stdio MCP 会话。
 *
 * 生命周期：`start()` 握手 → `listTools()` / `callTool()` → `close()`。
 * 任何一步失败都**不会**把整个 harness 带崩：调用方拿到的是普通 Error，转成工具结果即可。
 */
export class McpClient {
  readonly name: string;
  readonly config: McpServerConfig;
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private stderrTail: string[] = [];
  private exited = false;
  private readonly timeoutMs: number;
  private handshake?: McpHandshake;

  constructor(name: string, config: McpServerConfig) {
    this.name = name;
    this.config = config;
    this.timeoutMs = Math.max(100, config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  /** 起进程 + 握手。失败时自己收尾，不留孤儿进程。 */
  async start(): Promise<McpHandshake> {
    if (this.child) return this.handshake ?? {};
    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: (() => {
        const env: NodeJS.ProcessEnv = { ...scrubEnv(process.env, this.config.env), NO_COLOR: "1" };
        for (const key of Object.keys(env)) {
          if ((this.config.stripEnvPrefixes ?? []).some((prefix) => key.startsWith(prefix))) delete env[key];
        }
        return env;
      })(),
      stdio: ["pipe", "pipe", "pipe"],
      ...(this.config.shell ? { shell: true } : {}),
    }) as ChildProcessWithoutNullStreams;
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
    });
    child.on("error", (err) => this.failAll(new Error(`MCP 服务器 "${this.name}" 启动失败：${err.message}`)));
    child.on("exit", (code, signal) => {
      this.failAll(new Error(`MCP 服务器 "${this.name}" 已退出（code=${code ?? "?"} signal=${signal ?? "-"}）`));
    });

    const versions = this.config.protocolVersions?.length
      ? this.config.protocolVersions
      : [...SUPPORTED_PROTOCOL_VERSIONS];
    let lastError: unknown;
    for (const version of versions) {
      try {
        const result = (await this.request("initialize", {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "myprototype", version: "0.1.0" },
        })) as McpHandshake;
        this.handshake = {
          ...(result ?? {}),
          // 记的是**最先尝试的偏好版本**：和服务器回的版本不同 = 发生了回落
          requestedVersion: versions[0],
          unknownProtocolVersion:
            typeof result?.protocolVersion === "string" &&
            !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(result.protocolVersion),
        };
        this.notify("notifications/initialized", {});
        return this.handshake;
      } catch (err) {
        lastError = err;
        // 协议层面的拒绝（JSON-RPC 错误）才值得换版本重试；
        // 超时 / 进程退出重试没有意义。
        if (this.exited || !String((err as Error)?.message ?? "").startsWith("MCP 错误")) throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`MCP 服务器 "${this.name}" 拒绝所有协议版本`);
  }

  /** 拉取工具列表（处理分页）。 */
  async listTools(): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = (await this.request("tools/list", cursor ? { cursor } : {})) as {
        tools?: McpToolInfo[];
        nextCursor?: string;
      };
      for (const tool of result?.tools ?? []) {
        if (tool && typeof tool.name === "string") tools.push(tool);
      }
      if (!result?.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  /** 调用一个工具。`signal` 中止时发 `notifications/cancelled` 并立刻返回失败。 */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<McpCallResult> {
    return (await this.request(
      "tools/call",
      { name, arguments: args },
      { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) },
    )) as McpCallResult;
  }

  /** 最近多少行 stderr（诊断用：服务器崩了的时候通常这里有原因）。 */
  get stderr(): string[] {
    return [...this.stderrTail];
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      /* 已关 */
    }
    // 给服务器一点时间体面退出，再强杀
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);
  }

  // ─────────────────────── 内部：JSON-RPC ───────────────────────

  private request(
    method: string,
    params: unknown,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<unknown> {
    if (this.exited || !this.child) {
      return Promise.reject(new Error(this.exited ? `MCP 服务器 "${this.name}" 未连接` : `MCP 服务器 "${this.name}" 尚未启动`));
    }
    const id = this.nextId++;
    const timeoutMs = Math.max(100, opts.timeoutMs ?? this.timeoutMs);
    return new Promise<unknown>((resolve, reject) => {
      const pending: Pending = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      const cleanup = (): void => {
        if (pending.timer) clearTimeout(pending.timer);
        const signal = opts.signal;
        if (signal && pending.cleanup) signal.removeEventListener("abort", pending.cleanup);
        this.pending.delete(id);
      };
      pending.timer = setTimeout(() => {
        pending.reject(new Error(`MCP 调用超时（${timeoutMs}ms）：${this.name} / ${method}`));
        this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
      }, timeoutMs);
      if (opts.signal) {
        const onAbort = (): void => {
          this.notify("notifications/cancelled", { requestId: id, reason: "aborted" });
          pending.reject(new Error(`MCP 调用被取消：${this.name} / ${method}`));
        };
        pending.cleanup = onAbort;
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, pending);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: unknown): void {
    const child = this.child;
    if (!child || this.exited) return;
    try {
      child.stdin.write(JSON.stringify(message) + "\n");
    } catch (err) {
      this.failAll(new Error(`写入 MCP 服务器 "${this.name}" 失败：${err instanceof Error ? err.message : String(err)}`));
    }
  }

  /** stdio 传输是"一行一个 JSON"；不完整的行留在 buffer 里等下一次。 */
  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.stderrTail.push(`[非 JSON 输出] ${line.slice(0, 200)}`);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
        continue;
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const id = typeof message.id === "number" ? message.id : undefined;
    // 响应
    if (id !== undefined && ("result" in message || "error" in message)) {
      const pending = this.pending.get(id);
      if (!pending) return; // 超时/取消之后迟到的响应，丢弃
      if (message.error) {
        const err = message.error as { code?: number; message?: string; data?: unknown };
        pending.reject(new Error(`MCP 错误 ${err.code ?? "?"}：${err.message ?? "未知错误"}`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    // 服务器发来的请求：只认 ping，其余明确拒绝（不静默假装成功）
    if (id !== undefined && typeof message.method === "string") {
      if (message.method === "ping") {
        this.write({ jsonrpc: "2.0", id, result: {} });
      } else {
        this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `客户端未实现 ${message.method}` } });
      }
      return;
    }
    // 通知：忽略（日志类通知不是我们的状态源）
  }

  private failAll(err: Error): void {
    this.exited = true;
    const pendings = [...this.pending.values()];
    this.pending.clear();
    for (const pending of pendings) pending.reject(err);
  }
}
