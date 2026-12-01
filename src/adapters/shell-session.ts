/**
 * 持久 shell 会话（1.4）：一个长命进程，`cd` / 变量 / 函数能活过多次工具调用。
 *
 * ============================================================================
 * 一、为什么需要它
 * ============================================================================
 *
 * 现在每次 `run_shell` 都是**新进程**：`cd` 没了、`$env:FOO` 没了、`pip install` 之后
 * 的 `PATH` 也没了。模型于是被迫把很多命令拼成一行（`cd x; npm test`），而拼行又会
 * 掩盖真正的问题（"到底哪一步失败了"）。持久 shell 把"会话状态"还回来。
 *
 * ============================================================================
 * 二、怎么知道一条命令跑完了（这是全部难点）
 * ============================================================================
 *
 * 持久进程的 stdout 是一条流，没有"这一次调用的边界"。经典解法是**哨兵行**：
 * 把用户命令写进 stdin，紧接着写一条"报退出码"的语句，读到哨兵行就说明这条命令结束了。
 *
 *   PowerShell:  $global:LASTEXITCODE = $null
 *                <命令>
 *                $__ec = if ($?) { 0 } elseif ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 }
 *                Write-Output "<token>|<seq>|$__ec|$((Get-Location).Path)"
 *
 *   bash:        <命令>
 *                __ec=$?
 *                printf '%s|%s|%s|%s\n' "<token>" "<seq>" "$__ec" "$PWD"
 *
 * 三点讲究：
 *   1. **token 每次启动随机生成**（含 seq）：命令输出里碰巧出现同样一行的概率趋近于 0；
 *   2. **不带 `-i`**：非交互 shell 不回显输入、不打印提示符，流里只有命令输出；
 *   3. **哨兵里带 cwd**：状态是"模型看得见的事实"，不用另跑一条 `pwd` 去问。
 *
 * 已知边界：**heredoc / 多行字符串会把哨兵行吞掉**（它们一直吃到自己的结束符），
 * 结果是超时。这和"后台进程持续写 stdout"一起写在 README 已知边界里。
 *
 * ============================================================================
 * 三、失败模式
 * ============================================================================
 *
 *   - **超时**：杀进程树，**状态丢失**，本次返回已捕获的输出；下一条命令自动重启。
 *   - **进程死了**（用户输入 `exit`、崩溃）：下一条命令自动重启，结果里写明"已重启"。
 *   - **取消**（`ctx.signal`）：同超时处理（进程状态不可信，宁可重启）。
 * 三条都不抛异常：工具结果里说清楚就行。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";

export const SHELL_MAX_CAPTURE = 64_000;
export const SHELL_DEFAULT_TIMEOUT_MS = 60_000;

export interface ShellRunOptions {
  /** 切换并**保持**会话目录（不是一次性的 —— 持久 shell 里 cd 会留下） */
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ShellRunResult {
  /** 合并后的 stdout + stderr（未截断，截断交给工具层） */
  output: string;
  /** -1 = 不知道（超时/进程死掉） */
  exitCode: number;
  /** 执行完之后的会话目录 */
  cwd: string;
  durationMs: number;
  timedOut?: boolean;
  /** 这次调用前会话已经死了，被自动重启（cd/变量已丢） */
  restarted?: boolean;
  /** 捕获缓冲溢出（输出太长，中间丢了） */
  overflow?: boolean;
  /** 取消导致的重启 */
  cancelled?: boolean;
}

export interface PersistentShellOptions {
  /** 起始目录（也会随每次调用更新） */
  cwd: string;
  /** 环境变量（默认在 process.env 上补几个"别美化输出"的） */
  env?: NodeJS.ProcessEnv;
  /** 单条命令默认超时 */
  timeoutMs?: number;
  /** 测试用：自定义启动命令 */
  shell?: { file: string; args: string[] };
  /**
   * 启动时加载用户 profile 吗？默认 `none`（干净、可复现）。
   * `user` = 像用户自己的终端（PowerShell 去掉 -NoProfile；bash 用登录 shell）。
   * 取舍：用户别名/函数会改变命令行为，同一句话在两台机器上可能结果不同。
   */
  profile?: "none" | "user";
}

/** 会话模式（读 stdin）的启动命令；`profile` 决定要不要加载用户配置。 */
export function shellInvocation(profile: "none" | "user" = "none"): { file: string; args: string[] } {
  if (process.platform === "win32") {
    return {
      file: "powershell.exe",
      args: [
        "-NoLogo",
        ...(profile === "user" ? [] : ["-NoProfile"]),
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "-",
      ],
    };
  }
  return profile === "user" ? { file: "/bin/bash", args: ["-l", "-s"] } : { file: "/bin/bash", args: ["--noprofile", "--norc", "-s"] };
}

function shellCommand(profile: "none" | "user" = "none"): { file: string; args: string[] } {
  return shellInvocation(profile);
}

/** 单引号转义（PowerShell/batch 都用得上；bash 也兼容单引号字面量）。 */
function quotePath(p: string): string {
  return `'${p.replaceAll("'", "''")}'`;
}

interface Pending {
  seq: number;
  resolve(result: ShellRunResult): void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  startedAt: number;
  output: string;
  overflow: boolean;
  /** 这次调用前是否发生过重启 */
  restarted: boolean;
}

const DBG = process.env.myprototype_SHELL_DEBUG === "1";
const dbg = (event: string, detail: string): void => {
  if (DBG) process.stderr.write(`[shell:${event}] ${detail}\n`);
};

export class PersistentShell {
  private readonly opts: PersistentShellOptions;
  private child?: ChildProcessWithoutNullStreams;
  private buffer = "";
  private residual = "";
  private seq = 0;
  private token: string;
  private pending?: Pending;
  private dead = true;
  private starting?: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  private currentCwd: string;
  private killedBy?: string;
  /** 有没有成功启动过：用来区分"第一次启动"和"死掉重启"（前者不该提示状态丢失） */
  private everStarted = false;

  constructor(opts: PersistentShellOptions) {
    this.opts = opts;
    this.currentCwd = opts.cwd;
    this.token = randomBytes(6).toString("hex");
  }

  get cwd(): string {
    return this.currentCwd;
  }

  get alive(): boolean {
    return !this.dead;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** 起进程 + 建立起始目录。重复调用是安全的。 */
  async start(): Promise<void> {
    if (!this.dead && this.child) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const spec = this.opts.shell ?? shellCommand(this.opts.profile ?? "none");
      const child = spawn(spec.file, spec.args, {
        cwd: this.opts.cwd,
        windowsHide: true,
        env: {
          ...process.env,
          NO_COLOR: "1",
          GIT_PAGER: "cat",
          PAGER: "cat",
          TERM: "dumb",
          CI: "1",
          ...(this.opts.env ?? {}),
        },
      }) as ChildProcessWithoutNullStreams;
      this.child = child;
      this.dead = false;
      dbg("spawn", `${this.opts.cwd} pid=${child.pid}`);
      this.buffer = "";
      this.residual = "";
      this.token = randomBytes(6).toString("hex");

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.onData(chunk));
      child.stderr.on("data", (chunk: string) => this.onData(chunk));
      child.on("error", (err) => this.onExit(child, `启动失败：${err.message}`));
      child.on("exit", (code, signal) => this.onExit(child, `进程退出（code=${code ?? "?"} signal=${signal ?? "-"}）`));

      // 起一条"只设目录"的命令，顺便验证管道是活的
      const init = process.platform === "win32" ? `Set-Location -LiteralPath ${quotePath(this.opts.cwd)}` : `cd -- ${quotePath(this.opts.cwd)}`;
      const result = await this.exec(init, { timeoutMs: 10_000 });
      if (result.timedOut) throw new Error("shell 启动超时（10s 没有响应）");
      this.currentCwd = result.cwd || this.opts.cwd;
      this.everStarted = true;
    })();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  /**
   * 执行一条命令。**串行**：并发调用会排队（shell 是共享状态，不能并行）。
   */
  run(command: string, options: ShellRunOptions = {}): Promise<ShellRunResult> {
    const job = this.chain.catch(() => {}).then(async () => {
      let restarted = false;
      if (this.dead) {
        const firstStart = !this.everStarted;
        await this.start();
        // 第一次启动不算"重启"（没有状态可丢）
        restarted = !firstStart;
      }
      return this.exec(command, { ...options, restarted });
    });
    this.chain = job;
    return job;
  }

  /** 关机：先 `exit` 收尾，再强杀（超时就强杀）。 */
  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child) {
      this.dead = true;
      dbg("close-skip", "no child");
      return;
    }
    dbg("close", `pid=${child.pid}`);
    this.killedBy = "closed";
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    await this.killTree(child);
    this.dead = true;
  }

  // ─────────────────────── 内部 ───────────────────────

  private exec(command: string, options: ShellRunOptions & { restarted?: boolean } = {}): Promise<ShellRunResult> {
    const child = this.child;
    if (!child || this.dead) return Promise.reject(new Error("shell 未启动"));
    const seq = ++this.seq;
    const timeoutMs = Math.max(200, options.timeoutMs ?? this.opts.timeoutMs ?? SHELL_DEFAULT_TIMEOUT_MS);
    const script: string[] = [];
    if (options.cwd && options.cwd !== this.currentCwd) {
      script.push(process.platform === "win32" ? `Set-Location -LiteralPath ${quotePath(options.cwd)}` : `cd -- ${quotePath(options.cwd)}`);
    }
    script.push(...this.wrapCommand(command, seq));

    return new Promise<ShellRunResult>((resolve) => {
      const pending: Pending = {
        seq,
        resolve,
        startedAt: Date.now(),
        output: this.residual,
        overflow: false,
        restarted: options.restarted === true,
      };
      this.residual = "";
      this.pending = pending;
      pending.timer = setTimeout(() => {
        this.killedBy = `timeout(${timeoutMs}ms)`;
        void this.killTree(child);
        this.settle({ exitCode: -1, timedOut: true });
      }, timeoutMs);
      if (options.signal) {
        pending.signal = options.signal;
        pending.onAbort = () => {
          this.killedBy = "cancelled";
          void this.killTree(child);
          this.settle({ exitCode: -1, cancelled: true });
        };
        options.signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      try {
        child.stdin.write(script.join("\n") + "\n");
      } catch (err) {
        this.settle({ exitCode: -1 });
        this.dead = true;
      }
    });
  }

  /** 命令 + 哨兵（见文件头）。 */
  private wrapCommand(command: string, seq: number): string[] {
    if (process.platform === "win32") {
      return [
        "$global:LASTEXITCODE = $null",
        command,
        "$__myprototype_ec = if ($?) { 0 } elseif ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 }",
        `Write-Output ("${this.token}|${seq}|" + $__myprototype_ec + "|" + (Get-Location).Path)`,
      ];
    }
    return [
      command,
      "__myprototype_ec=$?",
      `printf '%s|%s|%s|%s\\n' "${this.token}" "${seq}" "$__myprototype_ec" "$PWD"`,
    ];
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    const pending = this.pending;
    if (!pending) {
      // 没有等待者：只可能是启动阶段的零碎输出，留着当残渣
      if (this.buffer.length > SHELL_MAX_CAPTURE) this.buffer = this.buffer.slice(-SHELL_MAX_CAPTURE);
      return;
    }
    // 缓冲区封顶：保留头尾（哨兵在尾部），中间丢弃并打标记。
    // 注意**不能只留尾部**：模型需要看到输出的开头（错误通常在前面）。
    if (this.buffer.length > SHELL_MAX_CAPTURE) {
      const half = Math.floor(SHELL_MAX_CAPTURE / 2);
      this.buffer = `${this.buffer.slice(0, half)}\n…[中间输出被丢弃]…\n${this.buffer.slice(-half)}`;
      pending.overflow = true;
    }
    const result = this.takeSentinel(pending.seq);
    if (result) {
      this.settle({ exitCode: result.exitCode, cwd: result.cwd });
    }
  }

  /** 在缓冲里找"本 seq 的哨兵行"，找到就把之前的字节作为输出返回。 */
  private takeSentinel(seq: number): { exitCode: number; cwd: string } | undefined {
    const marker = `${this.token}|${seq}|`;
    const index = this.buffer.indexOf(marker);
    if (index === -1) return undefined;
    const lineEnd = this.buffer.indexOf("\n", index);
    const line = this.buffer.slice(index, lineEnd === -1 ? undefined : lineEnd).trim();
    const rest = line.slice(marker.length);
    const parts = rest.split("|");
    const exitCode = Number.parseInt(parts[0] ?? "", 10);
    const cwd = parts.slice(1).join("|").trim();
    // 哨兵之前的字节 = 这条命令的输出；之后的字节是"迟到的输出"（后台进程之类），留给下一次
    if (this.pending) this.pending.output += this.buffer.slice(0, index);
    this.residual = lineEnd === -1 ? "" : this.buffer.slice(lineEnd + 1);
    this.buffer = "";
    return { exitCode: Number.isFinite(exitCode) ? exitCode : -1, cwd: cwd || this.currentCwd };
  }

  /** 结算当前等待者（超时/取消/正常都走这里）。 */
  private settle(info: { exitCode: number; cwd?: string; timedOut?: boolean; cancelled?: boolean }): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
    if (info.cwd) this.currentCwd = info.cwd;
    if (info.timedOut || info.cancelled) {
      // 进程状态不可信：杀掉，下一条命令自动重启
      this.dead = true;
      this.buffer = "";
      this.residual = "";
    }
    pending.resolve({
      output: pending.output,
      exitCode: info.exitCode,
      cwd: this.currentCwd,
      durationMs: Date.now() - pending.startedAt,
      ...(info.timedOut ? { timedOut: true } : {}),
      ...(info.cancelled ? { cancelled: true } : {}),
      ...(pending.restarted ? { restarted: true } : {}),
      ...(pending.overflow ? { overflow: true } : {}),
    });
  }

  /**
   * 进程退出/出错。
   *
   * **必须校验"退出的是不是我当前这个 child"**：超时重启后，旧进程的 `exit` 事件
   * 会迟到（taskkill 是异步的）。不校验就会把**新**进程的引用清成 undefined ——
   * 新 shell 从此没人关（泄漏），测试进程还会被它挂住。
   */
  private onExit(child: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.child !== child) {
      dbg("exit-ignored", `${reason} pid=${child.pid}`);
      return;
    }
    dbg("exit", `${reason} pid=${child.pid}`);
    this.dead = true;
    this.child = undefined;
    if (this.pending) {
      this.settle({ exitCode: -1 });
      this.residual = "";
      this.buffer = "";
    }
  }

  private async killTree(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (process.platform === "win32" && child.pid) {
      try {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } catch {
        /* ignore */
      }
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
}

// ─────────────────────── 会话登记（退出时统一收尾）───────────────────────

const live = new Set<PersistentShell>();

/** 建一个会话并登记（进程退出时统一杀）。 */
export function createShellSession(opts: PersistentShellOptions): PersistentShell {
  const session = new PersistentShell(opts);
  live.add(session);
  return session;
}

/** 关掉所有会话（main / server 退出时调用）。 */
export async function closeAllShellSessions(): Promise<void> {
  const sessions = [...live];
  live.clear();
  await Promise.all(sessions.map((s) => s.close().catch(() => {})));
}

export function liveShellSessionCount(): number {
  return live.size;
}
