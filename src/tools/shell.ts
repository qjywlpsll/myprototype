/**
 * Shell 执行工具（1.4：默认走**持久会话**，`cd` / 变量活过多次调用）。
 *
 * 两种模式：
 *   - **持久**（默认）：一个长命 shell 进程，命令串行写进去；超时/崩溃自动重启并说明。
 *   - **一次性**（`shellPersistent: false`）：每次新进程，行为同 1.4 之前。
 *
 * 为什么默认持久：模型不用再把命令拼成 `cd x; npm test` —— 拼行会掩盖"哪一步失败"。
 * 代价是**状态会串**（上一条命令的 cd 影响下一条），所以每次结果里都带上 `cwd`，
 * 让状态成为"看得见的事实"而不是隐式副作用。
 */

import { spawn } from "node:child_process";
import type { Tool, ToolContext, ToolOutcome } from "../domain/index.ts";
import {
  WIDER_MODES,
  escalationHintMarker,
  sandboxDenialMarker,
  sandboxFailure,
  validateEscalationArgs,
} from "../core/sandbox.ts";
import { wrapShellCommand } from "../adapters/sandbox.ts";

/**
 * shell 沙箱门（阶段 3）：danger 原样；受限模式必须能包沙箱（无后端 → fail-closed）；
 * shellSandbox=false 是部署显式选择非沙箱 shell（等价 DSH 的 bash-local）；支持一次升权。
 */
async function sandboxShellGate(
  command: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{
  outcome?: ToolOutcome;
  effective: import("../core/sandbox.ts").SandboxMode;
  wrapped?: { file: string; args: string[] };
}> {
  const sandbox = ctx.sandbox;
  if (!sandbox || sandbox.mode === "danger-full-access") return { effective: "danger-full-access" };
  let effective = sandbox.mode;
  const perms = input.sandbox_permissions;
  const justification = input.justification;
  if (effective === "read-only") {
    try {
      validateEscalationArgs(perms, justification);
    } catch (err) {
      return { effective, outcome: { content: sandboxFailure(err, "command", effective), isError: true } };
    }
    if (perms === undefined) {
      return {
        effective,
        outcome: {
          content: `${sandboxDenialMarker(effective)} 受限沙箱（${effective}）下拒绝执行 shell。\n${escalationHintMarker("command")}`,
          isError: true,
        },
      };
    }
    const target = String(perms) as import("../core/sandbox.ts").SandboxMode;
    if (!WIDER_MODES[effective].includes(target)) {
      return { effective, outcome: { content: `${sandboxDenialMarker(effective)} 升权目标必须比当前模式严格更宽`, isError: true } };
    }
    const approved = await sandbox.requestEscalation(target, String(justification));
    if (!approved) return { effective, outcome: { content: `${sandboxDenialMarker(effective)} 升权被拒绝；命令未执行。`, isError: true } };
    effective = target;
  }
  if (effective === "danger-full-access") return { effective };
  if (!sandbox.shellSandbox) return { effective };
  const inner =
    process.platform === "win32"
      ? { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command] }
      : { file: "/bin/bash", args: ["-c", command] };
  try {
    const wrapped = wrapShellCommand(effective, sandbox.workspaceRoot, inner);
    return { effective, wrapped: { file: wrapped.file, args: wrapped.args } };
  } catch (err) {
    return { effective, outcome: { content: sandboxFailure(err, "command", effective), isError: true } };
  }
}

/** 受限模式下用包装后的 argv 跑一次性命令（持久 shell 在受限模式下不适用）。 */
async function runWrappedShell(wrapped: { file: string; args: string[] }, command: string, cwd: string): Promise<ToolOutcome> {
  return await new Promise<ToolOutcome>((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(wrapped.file, wrapped.args, { cwd, windowsHide: true });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, 120_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 64_000) stdout = stdout.slice(0, 64_000);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 16_000) stderr = stderr.slice(0, 16_000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ content: `错误：沙箱 shell 启动失败 —— ${err.message}`, isError: true });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      const body = [stdout.trim(), stderr.trim() ? `[stderr]\n${stderr.trim()}` : ""].filter(Boolean).join("\n");
      resolve({
        content: `[sandboxed shell · ${command.slice(0, 60)}]\n${body || "（无输出）"}\n（退出码 ${code ?? "?"}）`,
        ...(code === 0 ? {} : { isError: true }),
      });
    });
  });
}

import { SECTION_ORDERS } from "../core/system-prompt.ts";
import fs from "node:fs";
import path from "node:path";
import {
  createShellSession,
  liveShellSessionCount,
  SHELL_DEFAULT_TIMEOUT_MS,
  type PersistentShell,
} from "../adapters/shell-session.ts";
import type { JobInfo, JobRegistry } from "../adapters/jobs.ts";
import { interpretExit } from "./command-semantics.ts";

const MAX_CHARS = 12_000;

function truncate(s: string, max = MAX_CHARS): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.45);
  const tail = max - head;
  return `${s.slice(0, head)}\n…[已省略中间 ${s.length - head - tail} 字符]…\n${s.slice(-tail)}`;
}

/**
 * 输出太长时**落盘**（Claude Code 的 persistedOutput 思路）：
 * 结果只给头尾，完整内容写进 `sessions/shell-output/`，模型可以再 read_file。
 * 放在 gitignored 的 sessions/ 下，不污染仓库。
 */
export function spillOutput(
  output: string,
  opts: { cwd: string; dir?: string },
): { path: string; chars: number } | undefined {
  if (output.length <= MAX_CHARS) return undefined;
  const dir = opts.dir ?? path.join(opts.cwd, "sessions", "shell-output");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `shell-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.log`);
  fs.writeFileSync(file, output, "utf8");
  return { path: path.relative(opts.cwd, file).split(path.sep).join("/"), chars: output.length };
}

const COMMON_PROPS = {
  command: { type: "string" as const, description: "要执行的命令" },
  timeout_ms: { type: "integer" as const, description: `超时毫秒，默认 ${SHELL_DEFAULT_TIMEOUT_MS}` },
};

// ─────────────────────── 一次性（1.4 之前的行为，保留）───────────────────────

/** 一次性执行：每次新进程。保留给"确定不想留状态"的场景与对照实验。 */
export const shellTool: Tool = {
  name: "run_shell",
  description:
    "在指定目录执行一条 shell 命令并返回输出（Windows 用 PowerShell）。用于跑测试、编译、git、装依赖等。超时可配置。",
  risk: "exec",
  sandboxAware: true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错。对 shell 尤其重要 ——
    // 模型把 "command" 拼错成 "cmd" 时，绝不能让 String(undefined) 变成空命令跑一遍
    additionalProperties: false,
    properties: {
      ...COMMON_PROPS,
      cwd: { type: "string", description: "相对工作目录的执行目录，可选" },
    },
    required: ["command"],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const command = String(input.command ?? "").trim();
    if (!command) return { content: "错误：command 为空。", isError: true };

    const gate = await sandboxShellGate(command, input as Record<string, unknown>, ctx);
    if (gate.outcome) return gate.outcome;
    if (gate.wrapped) return runWrappedShell(gate.wrapped, command, ctx.cwd);

    // 注意：cwd 参数已经过策略层的路径围栏检查才会走到这里。
    const cwd = input.cwd ? String(input.cwd) : ctx.cwd;
    const timeoutMs = Math.max(1000, Number(input.timeout_ms ?? SHELL_DEFAULT_TIMEOUT_MS));
    const isWin = process.platform === "win32";
    const file = isWin ? "powershell.exe" : "/bin/bash";
    const args = isWin
      ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]
      : ["-lc", command];

    const started = Date.now();
    return await new Promise<ToolOutcome>((resolve) => {
      let buf = "";
      let settled = false;
      const finish = (out: ToolOutcome) => {
        if (settled) return;
        settled = true;
        resolve(out);
      };

      const child = spawn(file, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1", GIT_PAGER: "cat", PAGER: "cat", CI: "1" },
      });

      const timer = setTimeout(() => {
        try {
          if (isWin) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
          else child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        finish({
          content:
            `错误：命令超时（${timeoutMs}ms）已被终止。\n--- 已捕获输出 ---\n${truncate(buf) || "(无输出)"}\n` +
            `提示：如果是交互式命令，请加非交互参数，或延后到后台执行。`,
          isError: true,
        });
      }, timeoutMs);

      const push = (d: Buffer) => {
        if (buf.length < MAX_CHARS * 4) buf += d.toString("utf8");
      };
      child.stdout?.on("data", push);
      child.stderr?.on("data", push);

      child.on("error", (err) => {
        clearTimeout(timer);
        finish({ content: `错误：无法启动 shell —— ${err.message}`, isError: true });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const ms = Date.now() - started;
        const body = buf.trim() || "(无输出)";
        const verdict = interpretExit(command, code ?? -1);
        const spilled = spillOutput(buf, { cwd });
        const notes = [
          ...(verdict.note ? [`[注：${verdict.note}]`] : []),
          ...(spilled ? [`[完整输出已落盘：${spilled.path}（${spilled.chars} 字符）]`] : []),
        ];
        resolve({
          content: [
            `${code === 0 ? "✓ 成功" : verdict.isError ? `✗ 退出码 ${code}` : `✓ 退出码 ${code}（不是失败）`}（${ms}ms）`,
            ...notes,
            truncate(body),
          ].join("\n"),
          isError: verdict.isError,
        });
      });
    });
  },
};

// ─────────────────────── 持久会话（默认）───────────────────────

export interface PersistentShellToolOptions {
  /** 会话起始目录 */
  cwd: string;
  /** 默认超时 */
  timeoutMs?: number;
  /** 注入会话（测试用；不传就懒创建并登记） */
  session?: PersistentShell;
  /** 后台任务登记表：有它才支持 `run_in_background`（每个 agent 一份） */
  jobs?: JobRegistry;
  /** 启动时加载用户 profile（默认 none = 干净可复现） */
  profile?: "none" | "user";
}

function formatRun(
  result: {
    output: string;
    exitCode: number;
    cwd: string;
    durationMs: number;
    timedOut?: boolean;
    cancelled?: boolean;
    restarted?: boolean;
    overflow?: boolean;
  },
  opts: { command: string; cwd: string; jobs?: JobRegistry },
): ToolOutcome {
  // 退出码语义：grep 没匹配 / diff 有差异不该被当成失败（见 command-semantics.ts）
  const verdict = interpretExit(opts.command, result.exitCode);
  const failed = result.timedOut || result.cancelled || verdict.isError;
  const status = result.timedOut
    ? `✗ 超时 · 会话已重启（cd/变量丢失）`
    : result.cancelled
      ? `✗ 已取消 · 会话已重启（cd/变量丢失）`
      : result.exitCode === 0
        ? `✓ 成功`
        : verdict.isError
          ? `✗ 退出码 ${result.exitCode}`
          : `✓ 退出码 ${result.exitCode}（不是失败）`;
  const head = `[${status} · ${result.durationMs}ms · cwd ${result.cwd}]`;
  const notes: string[] = [];
  if (verdict.note) notes.push(`[注：${verdict.note}]`);
  if (result.restarted) notes.push("这条命令执行前 shell 已重启：之前的 cd / 变量都没有了");
  if (result.overflow) notes.push("输出过长：捕获缓冲溢出，中间部分已丢弃");
  // 超时是最容易被"原样重试"浪费掉的失败：再跑一模一样的命令只会再等一分钟。
  // 明确告诉模型换哪三条路，而不是让它自己摸索。
  if (result.timedOut) {
    notes.push(
      "超时后**不要原样重试同一条命令**（会再等一轮超时）。换一条路：\n" +
        "  1. 加非交互参数（`-y` / `--no-input` / `CI=1` / `--yes`），避免卡在交互提示；\n" +
        "  2. 用 `run_in_background: true` 起后台任务，再用 job_output 增量看输出；\n" +
        "  3. 或者换更轻的命令（例如只查单个文件/单项数据），把范围缩小再跑。",
    );
  }

  // 长输出落盘：给模型一条能再读的路径，而不是把中间挖掉
  const spilled = spillOutput(result.output, { cwd: opts.cwd });
  const body = truncate(result.output.trim()) || "(无输出)";
  if (spilled) notes.push(`[完整输出已落盘：${spilled.path}（${spilled.chars} 字符，可 read_file 再看）]`);
  return {
    content: [head, ...notes, body].join("\n"),
    ...(failed ? { isError: true } : {}),
  };
}

/** 后台任务启动后的结果（立刻返回，不等命令结束）。 */
function formatJobStarted(job: JobInfo): ToolOutcome {
  return {
    content:
      `[后台任务 ${job.id} 已启动 · pid ${job.pid ?? "?"} · cwd ${job.cwd}]\n` +
      `日志：${job.logPath}\n` +
      `用 job_output({id:"${job.id}"}) 增量读输出，job_kill({id:"${job.id}"}) 结束它。不要用 sleep 轮询。`,
  };
}

/**
 * 持久 shell 工具。**同一进程内按 agent 共享一个会话**（每个 agent 一个）。
 *
 * 注意 `cwd` 参数语义变了：它会把**会话目录切过去并留着**（因为这就是 cd 的意义）；
 * 想一次性换目录，用命令里的 `Set-Location` / `cd` 自己再切回来。
 */
export function createShellTool(opts: PersistentShellToolOptions): Tool {
  let session: PersistentShell | undefined = opts.session;
  const timeoutMs = opts.timeoutMs ?? SHELL_DEFAULT_TIMEOUT_MS;
  const getSession = (): PersistentShell => {
    session ??= createShellSession({
      cwd: opts.cwd,
      timeoutMs,
      ...(opts.profile ? { profile: opts.profile } : {}),
    });
    return session;
  };

  return {
    name: "run_shell",
    description:
      "在**持久 shell 会话**里执行命令（Windows 用 PowerShell）：cd / 环境变量 / PATH 会活过多次调用。" +
      "用于跑测试、编译、git、装依赖等。命令串行执行；超时或崩溃会让会话重启（结果里会写明，状态丢失）。",
    risk: "exec",
  sandboxAware: true,
    // 会话是共享状态：不能并发
    isConcurrencySafe: () => false,
    promptSection: {
      order: SECTION_ORDERS.TOOL_SHELL,
      render: () =>
        `关于 shell（run_shell）：
- 这是一个**持久会话**：cd、环境变量、PATH、函数都会留到下一条命令。**不要**再写 \`cd x; cmd\` 这种拼接。
- 每条结果开头都有 \`[✓/✗ · 耗时 · cwd]\`：**先看 cwd**，确认你在哪个目录再继续。
- \`cwd\` 参数会把会话目录**切过去并保留**（等于替你执行了 cd），不是一次性的。
- 超时 / 进程崩溃 → 会话自动重启，cd 和变量会丢（结果里会写明）。重来之前先确认当前状态。
- 不要起长期占着 stdout 的后台进程：它们的输出会串到下一次结果里。
- heredoc / 多行字符串可能把命令结束标记吞掉导致超时 —— 长脚本请写到文件再执行。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...COMMON_PROPS,
        cwd: {
          type: "string",
          description: "把**会话目录**切到这里并保留（等价于 cd；不是一次性的）。相对路径按工作目录解析。",
        },
        run_in_background: {
          type: "boolean",
          description: "长命令放后台：立刻返回 job id，用 job_output 读输出（不占着这一轮）",
        },
      },
      required: ["command"],
    },
    async run(input, ctx): Promise<ToolOutcome> {
      const command = String(input.command ?? "").trim();
      if (!command) return { content: "错误：command 为空。", isError: true };
      const gate = await sandboxShellGate(command, input as Record<string, unknown>, ctx);
      if (gate.outcome) return gate.outcome;
      if (gate.wrapped) return runWrappedShell(gate.wrapped, command, ctx.cwd);
      const cwd = input.cwd ? String(input.cwd) : undefined;
      const perCallTimeout = Number(input.timeout_ms ?? timeoutMs);

      // 后台任务：**单独起一个进程**，不写进持久会话（否则输出会串台）
      if (input.run_in_background === true) {
        if (!opts.jobs) return { content: "错误：这个组合里没有后台任务登记表（jobs 不可用），请前台执行。", isError: true };
        try {
          const job = opts.jobs.start(command, { ...(cwd ? { cwd } : {}) });
          return formatJobStarted(job);
        } catch (err) {
          return { content: `错误：后台任务启动失败 —— ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
      }

      try {
        const result = await getSession().run(command, {
          ...(cwd ? { cwd } : {}),
          timeoutMs: Math.max(200, perCallTimeout),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        return formatRun(result, { command, cwd: opts.cwd, ...(opts.jobs ? { jobs: opts.jobs } : {}) });
      } catch (err) {
        return {
          content: `错误：shell 会话不可用 —— ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };
}

export { liveShellSessionCount };
