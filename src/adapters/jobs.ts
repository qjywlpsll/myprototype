/**
 * 后台任务（1.4 补充）：让长命令**边跑边看**，而不是把工具调用钉死到超时。
 *
 * ============================================================================
 * 为什么需要它（对照两家官方得到的教训）
 * ============================================================================
 *
 * 1.4 第一版只有"前台命令"：跑得久 → 超时 → 杀掉、会话重置。可现实里
 * 「跑测试 / 装依赖 / 起服务」都是长命令，杀掉等于白干。
 *
 * 两家官方都有后台任务，而且**DSH 更进一步**：每条命令从启动起就是一个 job，
 * 前台只是"有人在这等"，超时只是"不再等"，命令继续跑（`onExpiry: 'kill' | 'none'`）。
 * 我们没那么激进（持久 shell 是串行的，前台命令在 shell 里跑；超时只能杀），
 * 但至少要有**显式后台**这一条路：
 *
 *   run_shell({ command, run_in_background: true }) → 立刻返回 job id
 *   job_output({ id })  → 增量读输出（不重复交付）
 *   job_list()          → 看还在跑什么
 *   job_kill({ id })    → 杀掉
 *
 * ============================================================================
 * 二、为什么后台任务**不进持久 shell**
 * ============================================================================
 *
 * 持久 shell 的命令是一条一条排队、靠哨兵划分边界的；后台命令如果也写进同一个
 * shell，它的输出会插到下一条命令的边界里 —— 这正是 1.4 已知边界里那个"后台进程
 * 输出串台"的坑。所以后台任务**单独起一个进程**，stdout/stderr 直接写日志文件：
 *
 *   - 读输出 = 读文件（可以增量、可以回溯、不用改 shell 协议）；
 *   - 杀任务 = 杀进程树（不影响持久会话）；
 *   - 进程结束 → 日志里就是全部内容，模型可以随时再读。
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type JobStatus = "running" | "done" | "failed" | "killed";

export interface JobInfo {
  id: string;
  command: string;
  /** 首行短标签（≤120 字符，给 job_list / 完成通知用） */
  label: string;
  /** 任务类型（目前只有 shell；对齐 DSH 的 kind 概念，未来可加 pty/subagent） */
  kind: "shell";
  cwd: string;
  pid?: number;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  status: JobStatus;
  /** 日志文件绝对路径 */
  logPath: string;
  /** 已经交付给模型的字节数（增量读游标） */
  readOffset: number;
  /** 已经写进日志的字节数（用于"还有没有新内容"） */
  writtenBytes: number;
}

export interface JobOutput {
  id: string;
  status: JobStatus;
  /** 本次新增的文本（可能为空） */
  text: string;
  /** 日志总字节数 */
  totalBytes: number;
  /** 是否还有没读完的内容 */
  hasMore: boolean;
  exitCode?: number;
}

export interface JobRegistryOptions {
  /** 工作目录（也是默认执行目录） */
  cwd: string;
  /** 日志目录（默认 `<cwd>/sessions/shell-output`） */
  dir?: string;
  /** 同时允许跑多少个后台任务（默认 8）：超过就拒绝，不静默排队 */
  maxJobs?: number;
  /** 单次 `job_output` 最多返回多少字符 */
  maxOutputChars?: number;
  /** 测试用：自定义 shell 启动方式 */
  shell?: { file: string; args: (command: string) => string[] };
  /** 任务结束时的回调（对齐 DSH 的"完成通知"；只回调一次） */
  onFinish?: (job: JobInfo, outputTail: string) => void;
}

const DEFAULT_MAX_JOBS = 8;
const DEFAULT_MAX_OUTPUT_CHARS = 30_000;

function defaultShell(command: string): { file: string; args: string[] } {
  if (process.platform === "win32") {
    return {
      file: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
    };
  }
  return { file: "/bin/bash", args: ["-c", command] };
}

/** 后台任务登记表：一个 agent 一个（子代理有自己的一份，互不干扰）。 */
export class JobRegistry {
  private readonly opts: JobRegistryOptions;
  private readonly jobs = new Map<string, JobInfo>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly streams = new Map<string, fs.WriteStream>();
  private seq = 0;

  constructor(opts: JobRegistryOptions) {
    this.opts = opts;
  }

  get dir(): string {
    return this.opts.dir ?? path.join(this.opts.cwd, "sessions", "shell-output");
  }

  /** 起一个后台任务。返回 job（立即返回，不等命令结束）。 */
  start(command: string, options: { cwd?: string } = {}): JobInfo {
    const running = [...this.jobs.values()].filter((job) => job.status === "running").length;
    if (running >= (this.opts.maxJobs ?? DEFAULT_MAX_JOBS)) {
      throw new Error(`后台任务已达上限（${this.opts.maxJobs ?? DEFAULT_MAX_JOBS} 个在跑），先 job_kill 或等它们结束`);
    }
    fs.mkdirSync(this.dir, { recursive: true });
    const id = `job-${++this.seq}`;
    const logPath = path.join(this.dir, `${id}-${Date.now()}.log`);
    const cwd = options.cwd ?? this.opts.cwd;
    const spec = this.opts.shell ? this.opts.shell(command) : defaultShell(command);
    const child = spawn(spec.file, this.opts.shell ? spec.args : spec.args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: "1", GIT_PAGER: "cat", PAGER: "cat", TERM: "dumb", CI: "1" },
    });
    const stream = fs.createWriteStream(logPath, { flags: "a" });
    const job: JobInfo = {
      id,
      command,
      cwd,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
      startedAt: Date.now(),
      label: command.trim().split(/\r?\n/)[0]!.slice(0, 120),
      kind: "shell",
      status: "running",
      logPath,
      readOffset: 0,
      writtenBytes: 0,
    };
    this.jobs.set(id, job);
    this.children.set(id, child);
    this.streams.set(id, stream);

    const append = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      job.writtenBytes += Buffer.byteLength(text, "utf8");
      stream.write(text);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      append(Buffer.from(`\n[启动失败] ${err.message}`));
      this.finish(id, "failed", -1);
    });
    child.on("exit", (code, signal) => {
      if (job.status === "killed") return;
      const status: JobStatus = code === 0 ? "done" : "failed";
      this.finish(id, status, code ?? -1, signal);
    });
    return job;
  }

  list(): JobInfo[] {
    return [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  get(id: string): JobInfo | undefined {
    return this.jobs.get(id);
  }

  /**
   * 增量读输出。
   *
   * 默认**从上次交付的位置继续**（同一份内容不会发两次）；`fromStart` 重新从头读。
   * 输出不是"流式推送"，模型要自己再调一次 —— 这比"挂住等"简单，也不会卡住循环。
   */
  output(id: string, options: { fromStart?: boolean; maxChars?: number } = {}): JobOutput {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`没有这个后台任务：${id}（用 job_list 看有哪些）`);
    const maxChars = options.maxChars ?? this.opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    const start = options.fromStart ? 0 : job.readOffset;
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(job.logPath);
    } catch {
      buffer = Buffer.alloc(0);
    }
    // 按字符切，但游标按字节推进：多读一点再退回，保证不切坏 UTF-8
    const slice = buffer.subarray(Math.min(start, buffer.length));
    let text = slice.toString("utf8");
    let consumed = slice.length;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      consumed = Buffer.byteLength(text, "utf8");
    }
    job.readOffset = Math.min(start + consumed, buffer.length);
    return {
      id,
      status: job.status,
      text,
      totalBytes: buffer.length,
      hasMore: job.readOffset < buffer.length || job.status === "running",
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    };
  }

  /**
   * 读输出时等待任务结束（对齐 DSH 的 job_output wait）。
   * 超时返回当前状态但**不取消任务**——之后还能继续读。
   */
  async waitOutput(
    id: string,
    options: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<{ job: JobInfo; timedOut: boolean }> {
    const timeoutMs = Math.max(0, options.timeoutMs ?? 30_000);
    const pollMs = Math.max(50, options.pollMs ?? 100);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const job = this.get(id);
      if (job.status !== "running" || Date.now() >= deadline) {
        return { job, timedOut: job.status === "running" };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  kill(id: string): JobInfo {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`没有这个后台任务：${id}（用 job_list 看有哪些）`);
    const child = this.children.get(id);
    if (job.status !== "running" || !child) {
      throw new Error(`后台任务 ${id} 已经结束（status=${job.status}），不用再杀`);
    }
    job.status = "killed";
    job.endedAt = Date.now();
    this.killTree(child);
    return job;
  }

  /** 关掉所有还在跑的后台任务（进程退出时调用）。 */
  async closeAll(): Promise<void> {
    for (const [id, job] of this.jobs) {
      if (job.status !== "running") continue;
      job.status = "killed";
      const child = this.children.get(id);
      if (child) this.killTree(child);
    }
    for (const stream of this.streams.values()) {
      await new Promise<void>((resolve) => stream.end(() => resolve()));
    }
    this.streams.clear();
  }

  private finish(id: string, status: JobStatus, exitCode: number, signal?: string | null): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = status;
    job.exitCode = exitCode;
    job.endedAt = Date.now();
    if (signal) job.writtenBytes += 0;
    const stream = this.streams.get(id);
    if (stream) {
      stream.end();
      this.streams.delete(id);
    }
    this.children.delete(id);
    // 完成通知：对齐 DSH（有归属的任务结束时主动告诉模型，而不是等它轮询）。
    // 只回调一次；回调里给"还没读过的尾部输出"，避免模型再调 job_output 拿同样的东西。
    if (this.opts.onFinish) {
      let tail = "";
      try {
        const bytes = fs.readFileSync(job.logPath);
        tail = bytes.subarray(Math.max(0, job.readOffset)).toString("utf8").slice(-800);
      } catch {
        /* 日志还没落盘也无妨 */
      }
      try {
        this.opts.onFinish(job, tail);
      } catch {
        /* 通知失败不能影响任务收尾 */
      }
    }
  }

  private killTree(child: ChildProcess): void {
    if (process.platform === "win32" && child.pid) {
      try {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        return;
      } catch {
        /* 落到下面兜底 */
      }
    }
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

// ─────────────────────── 登记（进程退出统一收尾）───────────────────────

const live = new Set<JobRegistry>();

export function createJobRegistry(opts: JobRegistryOptions): JobRegistry {
  const registry = new JobRegistry(opts);
  live.add(registry);
  return registry;
}

export async function closeAllJobRegistries(): Promise<void> {
  const registries = [...live];
  live.clear();
  await Promise.all(registries.map((r) => r.closeAll().catch(() => {})));
}
