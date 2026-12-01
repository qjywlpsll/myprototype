/**
 * Workflow 运行时（阶段 3.4）：**子进程 + Node permission model**。
 *
 * 以前：同一进程里的 `node:vm` —— 只是"能力移除"，Node 官方文档明确说 vm 不能跑不受信任代码。
 * 现在：把脚本放进独立的 `node --permission` 子进程：
 *   - 文件系统默认全拒（不给 --allow-fs-read/--allow-fs-write）；
 *   - 子进程/worker/原生插件（不传 --allow-child-process/--allow-worker/--allow-addons）默认禁；
 *   - 脚本里的 agent/pipeline/parallel/phase/log 通过 **stdio JSON-RPC** 请求父进程执行，
 *     父进程仍然负责并发闸门、预算、事件、取消、超时。
 *
 * 边界（别夸大）：
 *   - 只保护 Node 代码（不保护 run_shell）；
 *   - permission model 不限制网络；
 *   - 不是 DSH 的 bwrap/seatbelt 路径，但这是**Windows 上零依赖能做到的真实文件隔离**。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

export type AgentOutcome = "completed" | "failed" | "cancelled";

export type WorkflowEvent =
  | { type: "phase"; name: string }
  | { type: "agent:start"; index: number; phase: string; label: string; prompt: string }
  | { type: "agent:done"; index: number; label: string; outcome: AgentOutcome; chars: number }
  | { type: "log"; message: string };

export type WorkflowStopReason = "completed" | "cancelled" | "error";

export interface AgentCallMeta {
  index: number;
  phase: string;
  signal?: AbortSignal;
}

export interface AgentCallOptions {
  preset?: string;
  thoroughness?: string;
  label?: string;
}

export interface WorkflowRunnerOptions {
  script: string;
  args?: unknown;
  maxConcurrent?: number;
  maxAgents?: number;
  timeoutMs?: number;
  /** 外部取消信号（父步骤中止、用户点停等） */
  signal?: AbortSignal;
  runAgent: (prompt: string, opts: AgentCallOptions, meta: AgentCallMeta) => Promise<string>;
  onEvent?: (e: WorkflowEvent) => void;
}

export interface WorkflowResult {
  ok: boolean;
  stopReason: WorkflowStopReason;
  value?: unknown;
  error?: string;
  stats: {
    agents: number;
    failed: number;
    cancelled: number;
    phases: string[];
    ms: number;
    /** 是否跑在 Node permission model 沙箱里（给调用方/审计看的） */
    permissionModel?: boolean;
  };
}

/** 并发闸门（FIFO）。 */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
  }
  release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function reasonOf(signal: AbortSignal | undefined): string {
  const r = signal?.reason;
  if (typeof r === "string" && r.length > 0) return r;
  if (r instanceof Error && r.message) return r.message;
  return "cancelled";
}

/** Node 22 叫 --experimental-permission，23+ 叫 --permission；按运行时支持自动选。 */
const PERMISSION_FLAG = process.allowedNodeEnvironmentFlags.has("--permission")
  ? "--permission"
  : "--experimental-permission";

/**
 * 子进程里的执行器（固定源码，通过 `node -e` 传入；不含任何 fs 访问）。
 *
 * 协议：
 *   父 → 子：一行 JSON `{type:"run", script, args}`
 *   子 → 父：`{type:"request", id, method:"agent", params:{prompt,opts}}`
 *            `{type:"notify", method:"phase"|"log", ...}`
 *            `{type:"done", value}` / `{type:"error", message}`
 *   父 → 子：`{type:"response", id, ok, result?, error?}`
 */
const CHILD_SOURCE = String.raw`
process.stdout.on("error", () => process.exit(0));
const pending = new Map();
let seq = 0;
let buffer = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const finish = (obj) => process.stdout.write(JSON.stringify(obj) + "\n", () => process.exit(0));
const request = (method, params) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  send({ type: "request", id, method, params });
});
const parse = (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "response") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || "workflow 子进程请求失败"));
  }
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) parse(line);
  }
});
const hooks = {
  agent: async (prompt, opts) => await request("agent", { prompt, opts }),
  phase: (name) => send({ type: "notify", method: "phase", name: String(name) }),
  log: (message) => send({ type: "notify", method: "log", message: String(message) }),
};
const pipeline = async (items, ...stages) => {
  if (!Array.isArray(items)) throw new Error("pipeline(items, ...stages) 的第一个参数必须是数组");
  if (stages.length === 0) throw new Error("pipeline 至少需要一个 stage 函数");
  for (const [i, stage] of stages.entries()) {
    if (typeof stage !== "function") throw new Error("pipeline 的第 " + (i + 1) + " 个 stage 不是函数");
  }
  return await Promise.all(items.map(async (item, index) => {
    let prev = item;
    for (const stage of stages) {
      try { prev = await stage(prev, item, index); } catch { return null; }
    }
    return prev;
  }));
};
const parallel = async (thunks) => {
  if (!Array.isArray(thunks)) throw new Error("parallel(thunks) 的参数必须是数组");
  return await Promise.all(thunks.map(async (t) => {
    try { return typeof t === "function" ? await t() : await t; } catch { return null; }
  }));
};
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const start = async (init) => {
  const fn = new AsyncFunction("agent", "pipeline", "parallel", "phase", "log", "args", "require", "module", "exports", "process", "fetch", "setTimeout", "Function", init.script);
  const value = await fn(hooks.agent, pipeline, parallel, hooks.phase, hooks.log, init.args, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
  finish({ type: "done", value });
};
process.stdin.on("end", () => {});
process.stdin.once("data", () => {});
// 父进程会先发 run；这里挂一个一次性入口（保持流式，避免等待 EOF）
let started = false;
const maybeStart = () => {
  if (started) return;
  started = true;
};
process.on("uncaughtException", (err) => {
  finish({ type: "error", message: err && err.message ? err.message : String(err) });
});
process.on("unhandledRejection", (err) => {
  finish({ type: "error", message: err && err.message ? err.message : String(err) });
});
// 真正等待 run 消息：覆盖上面的 data 监听，用同一个 buffer 逻辑
let initDone = false;
const onData = (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    if (!initDone) {
      initDone = true;
      let msg;
      try { msg = JSON.parse(line); } catch (err) { finish({ type: "error", message: "bad init: " + err.message }); }
      start(msg).catch((err) => {
        send({ type: "error", message: err && err.message ? err.message : String(err) });
        process.exit(0);
      });
    } else {
      parse(line);
    }
  }
};
process.stdin.removeAllListeners("data");
process.stdin.on("data", onData);
`;

interface ChildResponse {
  type: "response";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}
interface ChildRequest {
  type: "request";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}
interface ChildNotify {
  type: "notify";
  method: string;
  name?: string;
  message?: string;
}
interface ChildDone {
  type: "done" | "error";
  value?: unknown;
  message?: string;
}
type ChildMessage = ChildResponse | ChildRequest | ChildNotify | ChildDone;

function killTree(child: ChildProcess): void {
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    /* 尽力而为 */
  }
}

export async function runWorkflow(opts: WorkflowRunnerOptions): Promise<WorkflowResult> {
  const startedAt = Date.now();
  const maxAgents = Math.max(1, opts.maxAgents ?? 50);
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const gate = new Semaphore(Math.max(1, opts.maxConcurrent ?? 4));
  const emit = opts.onEvent ?? (() => {});
  const phases: string[] = [];
  let currentPhase = "main";
  const stats: WorkflowResult["stats"] = { agents: 0, failed: 0, cancelled: 0, phases, ms: 0 };
  const live = new Map<number, { label: string }>();
  const pending = new Set<Promise<unknown>>();
  let cancelReason: string | undefined;

  let child: ChildProcess | undefined;
  let exited = false;
  let exitError: string | undefined;
  let doneValue: unknown;
  let doneFlag = false;
  let childStderr = "";
  let inbound = 0;

  const cleanup = (): void => {
    if (child) killTree(child);
    child = undefined;
  };

  const settleCancelled = async (): Promise<WorkflowResult> => {
    cleanup();
    for (const [index, info] of live) {
      stats.cancelled++;
      emit({ type: "agent:done", index, label: info.label, outcome: "cancelled", chars: 0 });
    }
    live.clear();
    if (pending.size > 0) {
      await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, 300))]);
    }
    stats.ms = Date.now() - startedAt;
    return { ok: false, stopReason: "cancelled", error: `已取消：${cancelReason ?? "cancelled"}`, stats };
  };

  const markCancelled = (): void => {
    if (cancelReason === undefined) cancelReason = reasonOf(opts.signal);
  };
  if (opts.signal) {
    if (opts.signal.aborted) markCancelled();
    else opts.signal.addEventListener("abort", markCancelled, { once: true });
  }

  const handleRequest = async (req: ChildRequest): Promise<void> => {
    try {
      if (req.method !== "agent") throw new Error(`workflow 不认识的请求：${req.method}`);
      if (cancelReason !== undefined) throw new Error(`已取消：${cancelReason}`);
      assert(typeof req.params?.prompt === "string" && (req.params.prompt as string).trim().length > 0, "agent(prompt) 需要一个非空字符串 prompt");
      if (stats.agents >= maxAgents) {
        throw new Error(`子代理数量超限：本次运行最多 ${maxAgents} 个（已用 ${stats.agents}）`);
      }
      const index = ++stats.agents;
      const o = (typeof req.params?.opts === "object" && req.params?.opts !== null ? req.params.opts : {}) as Record<string, unknown>;
      const label = typeof o.label === "string" ? o.label : `agent-${index}`;
      const phase = typeof o.phase === "string" && o.phase.length > 0 ? o.phase : currentPhase;
      const prompt = req.params!.prompt as string;
      emit({ type: "agent:start", index, phase, label, prompt: prompt.slice(0, 120) });
      live.set(index, { label });
      const task = (async () => {
        await gate.acquire();
        try {
          if (cancelReason !== undefined) throw new Error(`已取消：${cancelReason}`);
          const text = await opts.runAgent(
            prompt,
            { preset: str(o.preset), thoroughness: str(o.thoroughness), label },
            { index, phase, ...(opts.signal ? { signal: opts.signal } : {}) },
          );
          live.delete(index);
          emit({ type: "agent:done", index, label, outcome: "completed", chars: text.length });
          return text;
        } catch (err) {
          live.delete(index);
          const outcome: AgentOutcome = cancelReason !== undefined ? "cancelled" : "failed";
          if (outcome === "cancelled") stats.cancelled++;
          else stats.failed++;
          emit({ type: "agent:done", index, label, outcome, chars: 0 });
          throw err;
        } finally {
          gate.release();
        }
      })();
      pending.add(task);
      void task.finally(() => pending.delete(task)).catch(() => {});
      const result = await task;
      respond(req.id, true, result);
    } catch (err) {
      respond(req.id, false, err instanceof Error ? err.message : String(err));
    }
  };

  /** 等已收到的 agent 请求全部处理完（子进程退出时 stdout 可能还在排队）。 */
  async function drainPending(deadlineMs = 2000): Promise<void> {
    const until = Date.now() + deadlineMs;
    while (Date.now() < until) {
      if (inbound === 0 && pending.size === 0) return;
      await new Promise((r) => setTimeout(r, 10));
      if (pending.size > 0) await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, 50))]);
    }
  }

  function respond(id: number, ok: boolean, resultOrError: unknown): void {
    if (!child?.stdin?.writable) return;
    try {
      // 子进程可能已经退出：写入失败只说明没人收，不应炸宿主
      child.stdin.on("error", () => {});
    } catch { /* ignore */ }
    const payload = ok ? { type: "response", id, ok: true, result: resultOrError } : { type: "response", id, ok: false, error: String(resultOrError) };
    try {
      child.stdin.write(JSON.stringify(payload) + "\n");
    } catch { /* 子进程已退出 */ }
  }

  const onLine = (line: string): void => {
    if (!line.trim()) return;
    let msg: ChildMessage;
    try {
      msg = JSON.parse(line) as ChildMessage;
    } catch {
      return;
    }
    if (msg.type === "request") {
      inbound++;
      void handleRequest(msg).finally(() => { inbound--; });
    }
    else if (msg.type === "notify") {
      if (msg.method === "phase" && msg.name) {
        phases.push(msg.name);
        currentPhase = msg.name;
        emit({ type: "phase", name: msg.name });
      } else if (msg.method === "log" && cancelReason === undefined) {
        emit({ type: "log", message: msg.message ?? "" });
      }
    } else if (msg.type === "done") {
      doneFlag = true;
      doneValue = msg.value;
    } else if (msg.type === "error") {
      exitError = msg.message ?? "workflow 子进程报错";
    }
  };

  const exitPromise = new Promise<number | null>((resolve) => {
    child = spawn(process.execPath, [PERMISSION_FLAG, "-e", CHILD_SOURCE], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        onLine(line);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      childStderr += chunk.toString("utf8");
      if (childStderr.length > 8000) childStderr = childStderr.slice(-8000);
    });
    child.once("close", (code) => {
      exited = true;
      resolve(code);
    });
    child.once("error", (err) => {
      exited = true;
      exitError = `workflow 子进程启动失败：${err.message}`;
      resolve(null);
    });
    // 发 init（必须等 spawn 成功；子进程 stdin 可写即可）
    child.stdin!.on("error", () => {});
    try {
      child.stdin!.write(JSON.stringify({ type: "run", script: opts.script, args: opts.args }) + "\n");
    } catch (err) {
      exitError = "workflow 子进程 stdin 写入失败：" + (err instanceof Error ? err.message : String(err));
    }
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const cancelPromise = new Promise<"cancelled">((resolve) => {
    if (cancelReason !== undefined) resolve("cancelled");
    else opts.signal?.addEventListener("abort", () => resolve("cancelled"), { once: true });
  });

  try {
    const first = await Promise.race([
      exitPromise.then((code) => ({ kind: "exit" as const, code })),
      timeoutPromise,
      cancelPromise,
    ]);
    if (first === "timeout") {
      cleanup();
      if (pending.size > 0) await Promise.allSettled([...pending]);
      throw new Error(`workflow 超时（${timeoutMs}ms）已中止`);
    }
    if (first === "cancelled") {
      // 给子进程一点时间把"已发出的 agent 请求"送到父进程，再合成 cancelled 事件
      await new Promise((r) => setTimeout(r, 150));
      return await settleCancelled();
    }
    if (cancelReason !== undefined) return await settleCancelled();
    // 子进程已退出：给 stdout 最后一批 data 事件一个微任务窗口，再判定结果
    await new Promise((r) => setTimeout(r, 100));
    if (exitError) throw new Error(exitError);
    if (!doneFlag) {
      throw new Error(
        `workflow 子进程异常退出（exit=${first.code}）${childStderr.trim() ? `：${childStderr.trim().slice(0, 400)}` : ""}`,
      );
    }
    await drainPending();
    stats.ms = Date.now() - startedAt;
    return {
      ok: true,
      stopReason: "completed",
      value: toHostValue(doneValue),
      stats: { ...stats, permissionModel: true },
    };
  } catch (err) {
    cleanup();
    await drainPending();
    stats.ms = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    if (cancelReason !== undefined) return await settleCancelled();
    return { ok: false, stopReason: "error", error: message, stats };
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", markCancelled);
    cleanup();
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** 子进程返回的是 JSON 值，已经是宿主 realm；这里只做兜底序列化。 */
function toHostValue(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value !== "object") return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}
