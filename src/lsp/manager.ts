/**
 * LSP 会话管理（1.5）：按「服务器 + 项目根」复用会话，按扩展名选服务器。
 *
 * 为什么要 manager 而不是每个工具调用起一个服务器：
 *   - 语言服务器启动一次要建索引（TypeScript 要分析整个项目），**每次调用重起会慢到没法用**；
 *   - 同一个文件要有稳定的版本号（增量同步），会话必须留着。
 *
 * 生命周期：进程级单例（main / server 启动时建），退出时 `closeAll()`。
 */

import fs from "node:fs";
import path from "node:path";
import {
  LspClient,
  type LspDiagnosticsResult,
  type LspOperation,
  type LspPosition,
  type LspServerConfig,
  type NavigationResult,
} from "./client.ts";
import { LspError } from "./errors.ts";
import type { Emit } from "../domain/index.ts";

export interface LspProblem {
  name: string;
  reason: string;
}

export interface LspManagerOptions {
  /** 工作目录（找项目根时的边界，也是默认根） */
  cwd: string;
  /** 服务器表（config.json 的 lspServers） */
  servers?: Record<string, LspServerConfig>;
  emit?: Emit;
}

export interface LspServerSummary {
  name: string;
  extensions: string[];
}

export interface LspDiagnosticsOutcome extends LspDiagnosticsResult {
  server: string;
  file: string;
  root: string;
}

const DEFAULT_ROOT_MARKERS = ["tsconfig.json", "jsconfig.json", "package.json", "pyproject.toml", "go.mod", "Cargo.toml", ".git"];

function normalizeExtensions(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().toLowerCase();
    if (!trimmed) continue;
    out.add(trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
  }
  return [...out];
}

export class LspManager {
  private readonly opts: LspManagerOptions;
  private readonly servers = new Map<string, LspServerConfig & { extensions: string[] }>();
  private readonly sessions = new Map<string, LspClient>();
  private readonly problems: LspProblem[] = [];
  /** 诊断请求串行：同一会话里版本号必须单调，并发调用会互相踩 */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: LspManagerOptions) {
    this.opts = opts;
    for (const [name, raw] of Object.entries(opts.servers ?? {})) {
      if (!raw || raw.disabled) continue;
      if (typeof raw.command !== "string" || !raw.command.trim()) {
        this.problems.push({ name, reason: "配置缺少 command" });
        continue;
      }
      const extensions = normalizeExtensions(raw.extensions);
      if (extensions.length === 0) {
        this.problems.push({ name, reason: "配置缺少 extensions（这个服务器负责哪些文件）" });
        continue;
      }
      this.servers.set(name, { ...raw, extensions });
    }
  }

  get configuredProblems(): readonly LspProblem[] {
    return this.problems;
  }

  get hasServers(): boolean {
    return this.servers.size > 0;
  }

  listServers(): LspServerSummary[] {
    return [...this.servers.entries()].map(([name, cfg]) => ({ name, extensions: [...cfg.extensions] }));
  }

  /** 按扩展名挑服务器（先配置先得）。 */
  serverFor(filePath: string): { name: string; config: LspServerConfig & { extensions: string[] } } | undefined {
    const ext = path.extname(filePath).toLowerCase();
    for (const [name, config] of this.servers) {
      if (config.extensions.includes(ext)) return { name, config };
    }
    return undefined;
  }

  /**
   * 找项目根：从文件所在目录往上找标记文件，**不越过 cwd**；找不到就用 cwd。
   * （语言服务器需要一个根来建索引；用错根会得到满屏"找不到模块"。）
   */
  rootFor(filePath: string, config: LspServerConfig): string {
    const markers = config.rootMarkers && config.rootMarkers.length > 0 ? config.rootMarkers : DEFAULT_ROOT_MARKERS;
    const cwd = path.resolve(this.opts.cwd);
    const abs = path.resolve(filePath);
    // 从文件所在目录**往上逐级**找标记文件；找到就用它（哪怕在 cwd 之外 ——
    // 语言服务器需要的是**真正的项目根**，cwd 只是工作目录）。
    let dir = path.dirname(abs);
    for (;;) {
      if (markers.some((marker) => fs.existsSync(path.join(dir, marker)))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    // 找不到标记：文件在 cwd 里就用 cwd，否则用它自己的目录（别硬塞到 cwd）
    const rel = path.relative(cwd, abs);
    const insideCwd = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    return insideCwd ? cwd : path.dirname(abs);
  }

  /** 拿（或建）会话。 */
  private async sessionFor(serverName: string, config: LspServerConfig & { extensions: string[] }, root: string): Promise<LspClient> {
    const key = `${serverName}::${root}`;
    const existing = this.sessions.get(key);
    if (existing?.alive) return existing;
    const client = new LspClient(serverName, config);
    this.sessions.set(key, client);
    try {
      const handshake = await client.start(root);
      this.opts.emit?.("lsp/connect", {
        server: serverName,
        root,
        serverName: handshake.serverInfo?.name,
        version: handshake.serverInfo?.version,
      });
      return client;
    } catch (err) {
      this.sessions.delete(key);
      await client.close().catch(() => {});
      throw err;
    }
  }

  /** 诊断一个文件（串行：同一会话里的文档版本不能乱）。 */
  async diagnosticsFor(filePath: string, options: { timeoutMs?: number } = {}): Promise<LspDiagnosticsOutcome> {
    const { abs, picked } = this.resolve(filePath);
    const root = this.rootFor(abs, picked.config);
    const job = this.chain.catch(() => {}).then(async () => {
      const client = await this.sessionFor(picked.name, picked.config, root);
      const started = Date.now();
      const synced = await client.syncDocument(abs);
      try {
        const result = await client.diagnosticsFor(abs, {
          version: synced.version,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
        this.opts.emit?.("lsp/diagnostics", {
          server: picked.name,
          file: path.relative(this.opts.cwd, abs).split(path.sep).join("/"),
          count: result.diagnostics.length,
          kind: result.kind,
          timedOut: result.timedOut,
          ms: Date.now() - started,
        });
        return { ...result, server: picked.name, file: abs, root };
      } catch (err) {
        // 会话可能已经死了：丢掉它，下一次调用会重建
        const key = `${picked.name}::${root}`;
        if (this.sessions.get(key) === client) this.sessions.delete(key);
        await client.close().catch(() => {});
        throw err;
      }
    });
    this.chain = job;
    return job;
  }

  /** 路径校验 + 选服务器（诊断和导航共用）。 */
  private resolve(filePath: string): {
    abs: string;
    picked: { name: string; config: LspServerConfig & { extensions: string[] } };
  } {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) throw new LspError("LSP_INVALID_ARGS", `文件不存在：${abs}`);
    if (!fs.statSync(abs).isFile()) throw new LspError("LSP_INVALID_ARGS", `不是文件：${abs}`);
    const picked = this.serverFor(abs);
    if (!picked) {
      const known = this.listServers()
        .map((s) => `${s.name}（${s.extensions.join(" ")}）`)
        .join("、");
      throw new LspError(
        "LSP_UNAVAILABLE",
        `没有负责 ${path.extname(abs) || "该类型"} 的语言服务器。已配置：${known || "（无）"}。` +
          `可以在 config.json 的 lspServers 里加一个。`,
      );
    }
    return { abs, picked };
  }

  /**
   * 执行一个只读导航操作。
   *
   * 传输类失败（服务器退出 / 超时）**重试一次**（DSH 的做法）：换一个新进程再来，
   * 只读操作重试是安全的。能力不支持不重试（重试也不会变支持）。
   */
  async navigationFor(
    filePath: string,
    operation: LspOperation,
    position: LspPosition,
    options: { timeoutMs?: number } = {},
  ): Promise<NavigationResult & { server: string; file: string; root: string }> {
    const { abs, picked } = this.resolve(filePath);
    const root = this.rootFor(abs, picked.config);
    const job = this.chain.catch(() => {}).then(async () => {
      const attempt = async (): Promise<NavigationResult> => {
        const client = await this.sessionFor(picked.name, picked.config, root);
        await client.syncDocument(abs);
        return client.navigate(abs, operation, position, {
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
      };
      try {
        const result = await attempt();
        return { ...result, server: picked.name, file: abs, root };
      } catch (err) {
        const retryable =
          err instanceof LspError && (err.code === "LSP_SERVER_EXITED" || err.code === "LSP_TIMEOUT");
        if (!retryable) throw err;
        const key = `${picked.name}::${root}`;
        const dead = this.sessions.get(key);
        if (dead) {
          this.sessions.delete(key);
          await dead.close().catch(() => {});
        }
        const result = await attempt();
        return { ...result, server: picked.name, file: abs, root };
      }
    });
    this.chain = job;
    return job;
  }

  async closeAll(): Promise<void> {
    const clients = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(clients.map((client) => client.close().catch(() => {})));
  }
}

// ─────────────────────── 进程级登记 ───────────────────────

const live = new Set<LspManager>();

export function createLspManager(opts: LspManagerOptions): LspManager {
  const manager = new LspManager(opts);
  live.add(manager);
  return manager;
}

export async function closeAllLspManagers(): Promise<void> {
  const managers = [...live];
  live.clear();
  await Promise.all(managers.map((manager) => manager.closeAll().catch(() => {})));
}
