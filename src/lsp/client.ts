/**
 * LSP 客户端（1.5）：把语言服务器的「语义诊断」接成工具。
 *
 * ============================================================================
 * 一、和我们已有的 MCP 客户端有什么不同
 * ============================================================================
 *
 * 都是「spawn 子进程 + JSON-RPC」，但**分帧方式完全不同**：
 *
 *   MCP：一行一个 JSON（换行分帧）
 *   LSP：`Content-Length: N\r\n\r\n<JSON>`（头部 + 空行 + 定长正文）
 *
 * 所以这里要自己实现**头部解析 + 定长读取**，消息可能被拆成任意块、也可能一个块里
 * 粘着好几条。分帧写对，后面才谈得上「诊断」。
 *
 * ============================================================================
 * 二、诊断有两条路（都要支持，按服务器能力选）
 * ============================================================================
 *
 *   1. **推（push，老路）**：`textDocument/didOpen` / `didChange` 之后，服务器主动发
 *      `textDocument/publishDiagnostics`。要「等」——等到该 uri 的通知，或者等到超时。
 *   2. **拉（pull，LSP 3.17）**：initialize 后若服务器声明 `diagnosticProvider`，
 *      直接 `textDocument/diagnostic` 请求，同步拿到结果；没有通知就不用等。
 *
 * 我们优先拉、没有就推。推的路径上「等多久」是个判断：等太短会漏诊，等太长会卡住。
 * 默认 8s（服务器首次分析整个项目可能慢），期间收到就早退。
 *
 * ============================================================================
 * 三、失败分类（和 shell / MCP 一个原则：不悬挂、说清楚）
 * ============================================================================
 *
 *   - 服务器起不来（命令不存在 / 立刻退出）→ 错误里带 stderr 尾部和「检查 lspServers 配置」
 *   - initialize 被拒 → 带服务器原话
 *   - 诊断超时 → 返回**已收到的**诊断 + `timedOut` 标记（不让模型以为「没有诊断」）
 *   - 请求超时 / 进程中途退出 → 错误，下一次调用自动重启
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { scrubEnv } from "../adapters/env.ts";
import { LspError } from "./errors.ts";
import fs from "node:fs";
import path from "node:path";

/** 一个语言服务器的配置（写在 config.json 的 lspServers 里）。 */
export interface LspServerConfig {
  /** 可执行命令，例如 `npx`、`typescript-language-server` */
  command: string;
  args?: string[];
  /** 负责哪些扩展名（大小写不敏感，可带可不带点） */
  extensions: string[];
  /** LSP 的 languageId（默认按扩展名推断） */
  languageId?: string;
  /** 额外环境变量 */
  env?: Record<string, string>;
  /** 项目根标记（默认 tsconfig.json / package.json / .git / pyproject.toml） */
  rootMarkers?: string[];
  /** 单次诊断等待上限（默认 8000ms） */
  timeoutMs?: number;
  /** 是否禁用 */
  disabled?: boolean;
  /** 是否经由 shell 启动（Windows 上跑 `npx` 这类 .cmd 包装时需要） */
  shell?: boolean;
  /** 单个源文件大小上限（默认 4MB）：太大就不交给服务器打开 */
  maxDocumentBytes?: number;
  /** 转发给 initialize 的 initializationOptions */
  initializationOptions?: unknown;
}

export interface LspPosition {
  /** 0-based（LSP 协议原生） */
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  /** 1=Error 2=Warning 3=Information 4=Hint（LSP 原生） */
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspDiagnosticsResult {
  diagnostics: LspDiagnostic[];
  /** true = 等到超时也没等到推送（不等于「没有问题」） */
  timedOut: boolean;
  /** pull = 拉到的；push = 服务器推的 */
  kind: "pull" | "push";
  /** 服务器版本（initialize 返回的 serverInfo） */
  serverInfo?: { name?: string; version?: string };
}

/** 支持的四个只读导航操作（DSH 的封闭词汇）。 */
export type LspOperation = "goToDefinition" | "findReferences" | "goToImplementation" | "hover";

export interface NormalizedLocation {
  uri: string;
  /** 0-based（协议原生） */
  range: LspRange;
}

export type NavigationResult =
  | { kind: "locations"; locations: NormalizedLocation[] }
  | { kind: "hover"; hover?: string };

export interface LspHandshake {
  capabilities?: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
}

const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 8_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** 路径 → `file:///` URI（Windows 盘符要变成 `/D:/...`）。 */
export function pathToUri(absPath: string): string {
  const normalized = path.resolve(absPath).split(path.sep).join("/");
  const withSlash = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return `file://${encodeURI(withSlash).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

/**
 * URI 归一化（**只用于内部匹配，不改发给服务器的原样 URI**）。
 *
 * 真服务器会自己改写 URI：typescript-language-server 把 `file:///C:/a.ts` 推成
 * `file:///c%3A/a.ts`（盘符小写 + 冒号转义）。不归一化就永远匹配不上推送的诊断 ——
 * 这是真跑才暴露的，假服务器默认照抄我们的写法，测不出来。
 */
export function normalizeUri(uri: string): string {
  let normalized: string;
  try {
    // decodeURI 不解析保留字符（`%3A` 就是冒号），所以 file: 之后整段用 decodeURIComponent
    normalized = uri.startsWith("file:") ? `file:${decodeURIComponent(uri.slice(5))}` : decodeURIComponent(uri);
  } catch {
    normalized = uri;
  }
  // 盘符统一小写（D:/x 与 d:/x 是同一个文件）
  normalized = normalized.replace(/^file:\/\/(?:\/)?([A-Za-z]):/, (_m, drive: string) => `file:///${drive.toLowerCase()}:`);
  return normalized;
}

/** `file:///` URI → 本地路径。 */
export function uriToPath(uri: string): string {
  const decoded = decodeURIComponent(uri.replace(/^file:\/\//, ""));
  const trimmed = decoded.startsWith("/") && /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
  return trimmed.split("/").join(path.sep);
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

/** 一个语言服务器会话。 */
export class LspClient {
  readonly name: string;
  readonly config: LspServerConfig;
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = Buffer.alloc(0);
  private stderrTail: string[] = [];
  private exited = false;
  private handshake?: LspHandshake;
  /** 文档缓存：uri → 版本（增量同步用全文替换，最简单也最不容易错） */
  private readonly versions = new Map<string, number>();
  /** 推送型诊断：uri → 最近一次收到内容 */
  private readonly pushed = new Map<string, { version: number; diagnostics: LspDiagnostic[]; at: number }>();
  private readonly pushWaiters = new Map<string, Array<() => void>>();
  /** 是否有拉取能力（initialize 返回） */
  private pullCapable = false;
  /** 服务器能力（initialize 返回，用于"操作是否支持"的判断） */
  private capabilities: Record<string, unknown> = {};
  private readonly requestTimeoutMs: number;
  private readonly maxDocumentBytes: number;

  constructor(name: string, config: LspServerConfig) {
    this.name = name;
    this.config = config;
    this.requestTimeoutMs = Math.max(1_000, config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxDocumentBytes = Math.max(1_024, config.maxDocumentBytes ?? 4_000_000);
  }

  get stderr(): string[] {
    return [...this.stderrTail];
  }

  get alive(): boolean {
    return !this.exited && this.child !== undefined;
  }

  /** 起进程 + initialize + initialized。重复调用安全。 */
  async start(rootDir: string): Promise<LspHandshake> {
    if (this.child && !this.exited) return this.handshake ?? {};
    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: rootDir,
      windowsHide: true,
      env: { ...scrubEnv(process.env, this.config.env), NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      ...(this.config.shell ? { shell: true } : {}),
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    this.exited = false;
    this.buffer = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      }
    });
    child.on("error", (err) =>
      this.failAll(new LspError("LSP_SPAWN_FAILED", `语言服务器 "${this.name}" 启动失败：${err.message}`)),
    );
    child.on("exit", (code, signal) =>
      this.failAll(new LspError("LSP_SERVER_EXITED", `语言服务器 "${this.name}" 已退出（code=${code ?? "?"} signal=${signal ?? "-"}）`)),
    );

    const result = (await this.request("initialize", {
      processId: process.pid,
      clientInfo: { name: "myprototype", version: "0.1.0" },
      rootUri: pathToUri(rootDir),
      workspaceFolders: [{ uri: pathToUri(rootDir), name: path.basename(rootDir) || "root" }],
      capabilities: {
        textDocument: {
          synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
          publishDiagnostics: { relatedInformation: true, versionSupport: true },
          diagnostic: {},
        },
        workspace: { configuration: false, workspaceFolders: false },
      },
      ...(this.config.initializationOptions !== undefined ? { initializationOptions: this.config.initializationOptions } : {}),
    })) as LspHandshake;
    this.handshake = result ?? {};
    const caps = (this.handshake.capabilities ?? {}) as Record<string, unknown>;
    this.capabilities = caps;
    this.pullCapable = caps.diagnosticProvider !== undefined;
    this.notify("initialized", {});
    return this.handshake;
  }

  /** 打开或刷新一个文档（全文同步）。返回新版本号。 */
  async syncDocument(filePath: string): Promise<{ uri: string; version: number; text: string }> {
    const uri = pathToUri(filePath);
    const key = normalizeUri(uri);
    const size = fs.statSync(filePath).size;
    if (size > this.maxDocumentBytes) {
      throw new LspError(
        "LSP_DOCUMENT_TOO_LARGE",
        `文件太大（${size} 字节 > ${this.maxDocumentBytes}），不交给语言服务器打开：${filePath}`,
      );
    }
    const text = fs.readFileSync(filePath, "utf8");
    const known = this.versions.get(key);
    if (known === undefined) {
      this.versions.set(key, 1);
      this.notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: this.config.languageId ?? languageIdFor(filePath),
          version: 1,
          text,
        },
      });
      return { uri, version: 1, text };
    }
    const version = known + 1;
    this.versions.set(key, version);
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
    return { uri, version, text };
  }

  /**
   * 等一个文档的诊断。
   *
   * 优先 pull（直接请求）；没有 pull 能力就等 push（didOpen/didChange 之后服务器会推）。
   */
  async diagnosticsFor(filePath: string, opts: { version: number; timeoutMs?: number }): Promise<LspDiagnosticsResult> {
    const uri = pathToUri(filePath);
    const key = normalizeUri(uri);
    const timeoutMs = Math.max(200, opts.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS);
    const serverInfo = this.handshake?.serverInfo;
    if (this.pullCapable) {
      const result = (await this.request(
        "textDocument/diagnostic",
        { textDocument: { uri } },
        { timeoutMs },
      )) as { kind?: string; items?: LspDiagnostic[] } | undefined;
      return {
        diagnostics: result?.items ?? [],
        timedOut: result?.kind === "unchanged" ? false : false,
        kind: "pull",
        ...(serverInfo ? { serverInfo } : {}),
      };
    }

    // push：如果已经有该版本（或更新）的诊断就直接用，否则等
    const existing = this.pushed.get(key);
    if (existing && existing.version >= opts.version) {
      return { diagnostics: existing.diagnostics, timedOut: false, kind: "push", ...(serverInfo ? { serverInfo } : {}) };
    }
    const got = await this.waitForPush(key, opts.version, timeoutMs);
    return {
      diagnostics: got ? (this.pushed.get(key)?.diagnostics ?? []) : (existing?.diagnostics ?? []),
      timedOut: !got,
      kind: "push",
      ...(serverInfo ? { serverInfo } : {}),
    };
  }

  // ─────────────────────── 导航（四个只读操作）───────────────────────

  /** 服务器是否声明了某个操作的能力（能力是布尔值或对象，未声明 = 不支持）。 */
  private supports(operation: LspOperation): boolean {
    const key =
      operation === "goToDefinition"
        ? "definitionProvider"
        : operation === "findReferences"
          ? "referencesProvider"
          : operation === "goToImplementation"
            ? "implementationProvider"
            : "hoverProvider";
    const value = this.capabilities[key];
    return value !== undefined && value !== false && value !== null;
  }

  /**
   * 执行一个只读导航操作。`position` 是 **0-based**（工具层负责从 1-based 转）。
   *
   * 对 `ContentModified`（-32801，服务器还在索引）做 3 次退避重试 —— 这是 Claude Code 的做法；
   * 其它错误直接抛出，由工具层带错误码呈现。
   */
  async navigate(
    filePath: string,
    operation: LspOperation,
    position: LspPosition,
    opts: { timeoutMs?: number } = {},
  ): Promise<NavigationResult & { version: number }> {
    if (!this.supports(operation)) {
      throw new LspError("LSP_UNSUPPORTED_OPERATION", `这个语言服务器没有声明 ${operation} 能力（${this.name}）`);
    }
    const uri = pathToUri(filePath);
    const method =
      operation === "goToDefinition"
        ? "textDocument/definition"
        : operation === "findReferences"
          ? "textDocument/references"
          : operation === "goToImplementation"
            ? "textDocument/implementation"
            : "textDocument/hover";
    const params =
      operation === "findReferences"
        ? { textDocument: { uri }, position, context: { includeDeclaration: true } }
        : { textDocument: { uri }, position };

    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    const delays = [300, 600, 1_200];
    let lastError: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        const raw = await this.request(method, params, { timeoutMs });
        const version = this.versions.get(normalizeUri(uri)) ?? 0;
        if (operation === "hover") return { kind: "hover", hover: normalizeHover(raw), version };
        return { kind: "locations", locations: normalizeLocations(raw), version };
      } catch (err) {
        lastError = err;
        const isContentModified = err instanceof LspError && err.rpcCode === -32801;
        if (!isContentModified || attempt === delays.length) throw err;
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]!));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  async closeDocument(filePath: string): Promise<void> {
    const uri = pathToUri(filePath);
    const key = normalizeUri(uri);
    if (!this.versions.has(key)) return;
    this.versions.delete(key);
    this.pushed.delete(key);
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  /** 优雅退出（shutdown → exit → 强杀兜底）。 */
  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child) {
      this.exited = true;
      return;
    }
    try {
      await this.request("shutdown", null, { timeoutMs: 1_500 }).catch(() => {});
      this.notify("exit", null);
    } catch {
      /* 忽略：下面强杀 */
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
          else child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 800);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.exited = true;
    this.failAll(new Error("语言服务器已关闭"));
  }

  // ─────────────────────── 内部：RPC ───────────────────────

  private request(method: string, params: unknown, opts: { timeoutMs?: number } = {}): Promise<unknown> {
    if (this.exited || !this.child) return Promise.reject(new LspError("LSP_SERVER_EXITED", `语言服务器 "${this.name}" 未连接`));
    const id = this.nextId++;
    const timeoutMs = Math.max(200, opts.timeoutMs ?? this.requestTimeoutMs);
    return new Promise<unknown>((resolve, reject) => {
      const pending: Pending = { resolve, reject };
      pending.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new LspError("LSP_TIMEOUT", `语言服务器请求超时（${timeoutMs}ms）：${method}`));
        this.notify("$/cancelRequest", { id });
      }, timeoutMs);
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
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    try {
      child.stdin.write(Buffer.concat([header, body]));
    } catch (err) {
      this.failAll(new Error(`写入语言服务器失败：${err instanceof Error ? err.message : String(err)}`));
    }
  }

  /** 分帧：Content-Length 头部 + 空行 + 定长正文；可能拆包/粘包。 */
  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        // 头部里没有长度：丢掉这一段，别卡死
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number.parseInt(match[1]!, 10);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) return; // 正文还没到齐
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + length);
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(body) as Record<string, unknown>;
      } catch {
        this.stderrTail.push(`[非 JSON 消息] ${body.slice(0, 200)}`);
        continue;
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const id = typeof message.id === "number" ? message.id : undefined;
    // 服务器 → 客户端的请求：能回答的都回答，避免服务器等死
    if (id !== undefined && typeof message.method === "string" && !("result" in message) && !("error" in message)) {
      this.handleServerRequest(id, message.method, message.params);
      return;
    }
    // 响应
    if (id !== undefined && ("result" in message || "error" in message)) {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        const err = message.error as { code?: number; message?: string };
        pending.reject(new LspError("LSP_SERVER_ERROR", `LSP 错误 ${err.code ?? "?"}：${err.message ?? "未知错误"}`, err.code));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    // 通知
    const method = message.method;
    if (method === "textDocument/publishDiagnostics") {
      const params = message.params as { uri?: string; version?: number; diagnostics?: LspDiagnostic[] } | undefined;
      if (!params?.uri) return;
      const key = normalizeUri(params.uri);
      const version = params.version ?? this.versions.get(key) ?? 0;
      this.pushed.set(key, { version, diagnostics: params.diagnostics ?? [], at: Date.now() });
      const waiters = this.pushWaiters.get(key);
      if (waiters) {
        this.pushWaiters.delete(key);
        for (const wake of waiters) wake();
      }
      return;
    }
    if (method === "window/logMessage" || method === "window/showMessage") {
      const params = message.params as { message?: string } | undefined;
      if (params?.message) {
        this.stderrTail.push(`[${String(method)}] ${params.message}`);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      }
    }
    // 其它通知（$ / telemetry 之类）忽略
  }

  /** 服务器发来的请求：按 LSP 约定返回**空结果**，不阻塞服务器。 */
  private handleServerRequest(id: number, method: string, params: unknown): void {
    if (method === "workspace/configuration") {
      const items = (params as { items?: unknown[] } | undefined)?.items ?? [];
      this.write({ jsonrpc: "2.0", id, result: items.map(() => null) });
      return;
    }
    if (method === "client/registerCapability" || method === "client/unregisterCapability") {
      this.write({ jsonrpc: "2.0", id, result: null });
      return;
    }
    if (method === "window/workDoneProgress/create") {
      this.write({ jsonrpc: "2.0", id, result: null });
      return;
    }
    if (method === "workspace/workspaceFolders") {
      this.write({ jsonrpc: "2.0", id, result: [] });
      return;
    }
    if (method === "workspace/applyEdit") {
      this.write({ jsonrpc: "2.0", id, result: { applied: false, failureReason: "只读客户端" } });
      return;
    }
    // 其余：明确回「不支持」，别让服务器等
    this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `客户端未实现 ${method}` } });
  }

  private waitForPush(uri: string, minVersion: number, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const waiters = this.pushWaiters.get(uri);
        if (waiters) this.pushWaiters.set(uri, waiters.filter((w) => w !== wake));
        resolve(false);
      }, timeoutMs);
      const wake = (): void => {
        if (settled) return;
        const got = this.pushed.get(uri);
        if (!got || got.version < minVersion) return; // 版本太旧，继续等
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      const waiters = this.pushWaiters.get(uri) ?? [];
      waiters.push(wake);
      this.pushWaiters.set(uri, waiters);
    });
  }

  private failAll(err: Error): void {
    this.exited = true;
    this.child = undefined;
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }
}

/** 扩展名 → LSP languageId 的默认映射（够用就行，可被配置覆盖）。 */
export function languageIdFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, "");
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "typescriptreact",
    js: "javascript",
    jsx: "javascriptreact",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    go: "go",
    rs: "rust",
    c: "c",
    h: "c",
    cpp: "cpp",
    hpp: "cpp",
    java: "java",
    json: "json",
    md: "markdown",
    css: "css",
    html: "html",
    sh: "shellscript",
    yml: "yaml",
    yaml: "yaml",
  };
  return map[ext] ?? "plaintext";
}
/** `Location` / `LocationLink` → 规范化位置（只保留 uri + range）。 */
export function normalizeLocations(raw: unknown): NormalizedLocation[] {
  if (raw === null || raw === undefined) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: NormalizedLocation[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    // LocationLink：targetUri + targetSelectionRange / targetRange
    if (typeof record.targetUri === "string") {
      const range = (record.targetSelectionRange ?? record.targetRange) as LspRange | undefined;
      if (range) out.push({ uri: record.targetUri, range });
      continue;
    }
    // Location：uri + range
    if (typeof record.uri === "string" && record.range) {
      out.push({ uri: record.uri, range: record.range as LspRange });
    }
  }
  return out;
}

/** `Hover.contents`（MarkupContent / MarkedString / 数组）→ 纯文本；空 → undefined。 */
export function normalizeHover(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const contents = (raw as { contents?: unknown }).contents;
  const parts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.trim()) parts.push(value.trim());
      return;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (typeof record.value === "string") push(record.value);
    }
  };
  if (Array.isArray(contents)) for (const item of contents) push(item);
  else push(contents);
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}