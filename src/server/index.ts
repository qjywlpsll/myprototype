/**
 * Web UI 服务端：零依赖 node:http + SSE。
 *
 * 它只是一个**事件流的另一个消费者** —— 和 CLI 消费的是同一份 `AgentEvent`。
 * 这正是"循环不做副作用"的回报：加一个 UI 不需要改循环一行。
 *
 *   GET    /                    页面
 *   GET    /api/events          SSE 事件流（?since=N 只补 N 之后的事件）
 *   GET    /api/state           侧栏状态（会话统计 / 计量 / 锚点 / 子代理 / 待回答）
 *   POST   /api/run             启动一次运行 { task, policy }（同一活动会话内多轮追加；policy: readonly/ask/allow/trust）
 *   POST   /api/answer          回答模型提的问题 { id, answer }
 *   POST   /api/stop            取消当前运行
 *
 *   会话（新）：
 *   GET    /api/sessions               会话列表（只列顶层会话；子代理会话不进侧栏）
 *   GET    /api/sessions/history?id=   某个会话的完整事件日志（页面刷新后重放）
 *   POST   /api/sessions/new           清空活动会话（下一次 /api/run 新建）
 *   POST   /api/sessions/select        切换活动会话 { id } → 返回该会话日志
 *   DELETE /api/sessions?id=           删除会话文件（删当前会话则回欢迎态）
 *
 * 会话切换/新建/删除在**运行中一律 409**：一轮运行的中途换会话，历史会缺半截，
 * 与其糊起来不如拒绝（运行结束再切）。
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Agent } from "../core/loop.ts";
import { Session } from "../core/session.ts";
import { SESSIONS_DIR } from "../core/paths.ts";
import {
  isSealedSegmentName,
  readEventLines,
  sessionActivePath,
  sessionLedgerPath,
  sessionLogPaths,
  sessionManifestPath,
} from "../core/session-storage.ts";
import { idleMsSince, markHumanActivity } from "../core/human-activity.ts";
import { HISTORY_MAX_TURNS, HISTORY_MAX_EVENTS, windowSessionHistory } from "../core/history-window.ts";
import { COMPACTION_INSTRUCTION } from "../core/compaction.ts";
import { compactNow } from "../core/manual-compact.ts";
import { TokenMeter } from "../core/token-meter.ts";
import { loadConfig } from "../adapters/config.ts";
import type { McpAttachResult } from "../mcp/tools.ts";
import type { LspManager } from "../lsp/manager.ts";
import { DeepSeekLlm } from "../adapters/llm.ts";
import { policyByName } from "../adapters/policy.ts";
import { normalizePolicyName } from "../core/policy-modes.ts";
import { AutoApproveChannel } from "../adapters/approval.ts";
import { WebApprovalChannel } from "./approval.ts";
import { WebQuestionChannel } from "./question.ts";
import { defaultRegistry } from "../tools/index.ts";
import type { Message } from "../domain/index.ts";
import { defaultSystemPromptRegistry } from "../core/system-prompt.ts";
import { ToolExecutor } from "../tools/executor.ts";
import { createAnchorTool, createRetractAnchorTool } from "../tools/anchor.ts";
import { createTodoTool } from "../tools/todo.ts";
import { createGoalTools } from "../tools/goal.ts";
import { GoalRuntime, driveToGoal } from "../core/goal-driver.ts";
import { createExitPlanModeTool } from "../tools/plan.ts";
import { createScheduleTools, tickSchedules } from "../tools/schedule.ts";
import { ScheduleStore } from "../core/schedule.ts";
import { formatJobNotification } from "../tools/jobs.ts";
import { appendPlanMode, readPlanMode } from "../core/plan-mode.ts";
import { countTodos, readTodos } from "../core/todo.ts";
import { readGoal } from "../core/goal.ts";
import { createAskUserTool } from "../tools/ask-user.ts";
import { createWebFetchTool, createWebSearchTool } from "../tools/web.ts";
import { createSkillTool } from "../tools/skill.ts";
import { createMemoryTools } from "../tools/memory.ts";
import { createCraftTools } from "../tools/craft.ts";
import { createMemoryApi } from "./memory-api.ts";
import { buildL3Block, MEMORY_DIR } from "../core/memory.ts";
import { distill } from "../core/memory-distill.ts";
import { InstructionSet } from "../core/instructions.ts";
import { discoverSkills } from "../core/skills.ts";
import { attachMcpTools, createMcpLoaderTool, formatMcpCatalog } from "../mcp/tools.ts";
import { buildPreamble } from "../core/preamble.ts";
import { closeAllShellSessions } from "../adapters/shell-session.ts";
import { closeAllJobRegistries } from "../adapters/jobs.ts";
import { createLspManager, closeAllLspManagers } from "../lsp/manager.ts";
import { createLspTool } from "../tools/lsp.ts";
import { AttachmentStore } from "../adapters/attachments.ts";
import { installProcessGuards } from "../adapters/fatal.ts";
import { Breaker } from "../core/breaker.ts";
import { readAnnotations, patchAnnotation, type SessionAnnotation } from "../core/session-meta.ts";
import { setAttachmentStore } from "../tools/fs.ts";
import { BROWSER_SERVER_NAME, expandBrowserUse } from "../adapters/browser-use.ts";
import type { ImageMeta } from "../domain/index.ts";
import { foldQuestions, lateAnswerText, readAnswers, validateAnswers } from "../core/question-state.ts";
import { SubagentHub, createSubagentTool, createSendMessageTool, createInterruptAgentTool } from "../subagent/hub.ts";
import { createWorkflowTool } from "../workflow/tool.ts";
import { StaffRuntime } from "../staff/runtime.ts";
import { appendSessionReport, takeSessionReports } from "../staff/reports.ts";
import { readRegistry as readStaffRegistry, findEmployee as findStaffEmployee, updateEmployee as updateStaffEmployee } from "../staff/store.ts";
import { TaskStore } from "../team/task-store.ts";
import { TaskDispatcher } from "../team/dispatcher.ts";
import { TriggerService } from "../triggers/service.ts";
import { createTriggerTools } from "../triggers/tools.ts";
import type { Emit, Tool } from "../domain/index.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const PORT = Number(process.env.PORT ?? 7317);
const HOST = "127.0.0.1";


// ─────────────────────── SSE 广播 ───────────────────────

const clients = new Set<http.ServerResponse>();

/**
 * 事件回放缓冲 + 单调帧号。
 *
 * 帧号解决"刷新页面时重放历史"的重复问题：前端先读 /api/sessions/history 重建
 * 落盘的历史，再拿那次响应里的 frameSeq 作为 since 连 SSE —— 只补快照之后的新帧，
 * 不多不少。（早年是整段回放，和落盘日志重放会撞车。）
 */
let frameSeq = 0;
const history: Array<{ f: number; line: string }> = [];
const HISTORY_MAX = 1200;

function broadcast(payload: Record<string, unknown>): void {
  const f = ++frameSeq;
  const line = `data: ${JSON.stringify({ ...payload, _f: f })}\n\n`;
  history.push({ f, line });
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
  for (const c of clients) {
    try {
      c.write(line);
    } catch {
      clients.delete(c);
    }
  }
}

/** 子代理状态（侧栏用）：事件流里来，不额外查询 hub。 */
const agentStates = new Map<string, string>();

function makeEmit(): Emit {
  return (type, data) => {
    if (type === "subagent/start") agentStates.set(String(data.name), "running");
    if (type === "subagent/settled") agentStates.set(String(data.name), String(data.status));
    broadcast({ type, ...data });
  };
}

// ─────────────────────── 运行态 ───────────────────────

interface RunState {
  controller: AbortController;
  session: Session;
  agent: Agent;
  emit: Emit;
  startedAt: number;
  /** policy=ask 时才有：等待用户在页面上点批准 */
  approvals?: WebApprovalChannel;
  /** 模型提问时才有（ask_user）：前台等待 + 迟到回答 */
  questions?: WebQuestionChannel;
}

interface QueuedTurn {
  text: string;
  policy: string;
  planMode: boolean;
  images: ImageMeta[];
}

let currentRun: RunState | undefined;
/** 用户在当前轮运行时发来的消息：排队，当前轮结束后自动提交（不插进当前轮）。 */
const queuedTurns: QueuedTurn[] = [];

function clearQueuedTurns(reason: string): void {
  if (queuedTurns.length === 0) return;
  queuedTurns.length = 0;
  broadcast({ type: "notice", level: "warn", message: `已清空排队消息：${reason}` });
}

// 进程级兜底（课件七层里的第 6 层）：Web 模式下最怕的就是一个漏网的异步异常
// 把整个服务带走 —— 所有页面一起掉线、正在跑的会话全部丢失。
// 策略：记日志 + 广播提示 + 作废当前这一轮，**进程继续服务**。
// 这不是免死金牌：`uncaughtException` 之后进程状态不保证干净，修还是要修。
installProcessGuards({
  log: (line) => console.error(line),
  onFatal: (err, kind) => {
    broadcast({ type: "notice", level: "error", message: `内部异常已拦下（${kind}）：${err.message}，本次运行作废` });
    const run = currentRun;
    if (!run) return;
    run.approvals?.denyAll("服务内部异常，本次运行作废");
    run.controller.abort(`内部异常（${kind}）：${err.message}`);
  },
});

/**
 * MCP 服务器在**进程级**连接（不是每轮）：外部服务器可能有状态（缓存、浏览器会话），
 * 每轮重连既慢又会丢状态。工具对象和本地工具一样注册进每轮的工具表。
 */
let lspManager: LspManager | undefined;

let mcp: McpAttachResult = { tools: [], clients: [], servers: [], failures: [], pendingLoaders: [] };
/**
 * 上一轮运行留着（不销毁）：前台超时的提问仍可回答，
 * 那时的答案要靠 `agent.deliver()` 唤醒一轮新的。运行结束后它只服务这一件事。
 */
let lastRun: RunState | undefined;

/**
 * 长期员工运行时（Host 级）：进程启动时按配置创建，跨 `/api/run` 存活。
 * 员工有自己的会话/日志/记忆；这里只负责把"员工决定汇报"的消息转给 leader。
 */
let staffRuntime: StaffRuntime | undefined;

/**
 * 最后一次**人工使用**的会话（跨重启）。
 *
 * 定时任务 target=this_session 表示"追加到当前会话"；宿主内存里的 activeSession
 * 重启就没了，所以把人工动作（发消息 / 在侧栏切会话）的会话 id 落一份到磁盘。
 * 注意这是**人工**动作的会话，不记定时任务自己开出来的会话 —— 否则自检会把
 * 上一次自检会话当成"用户的当前会话"，又变成"另一个会话"。
 */
const LAST_ACTIVE_FILE = path.join(SESSIONS_DIR, "last-active-session.json");

function rememberActiveSession(session: Session): void {
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(
      LAST_ACTIVE_FILE,
      JSON.stringify({ id: session.id, at: new Date().toISOString() }),
      "utf8",
    );
  } catch {
    /* 打点失败不影响主流程 */
  }
}

function loadRememberedSession(): Session | undefined {
  let id: string | undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(LAST_ACTIVE_FILE, "utf8")) as { id?: unknown };
    if (typeof parsed.id === "string" && parsed.id.trim()) id = parsed.id.trim();
  } catch {
    /* 还没有打点文件：走下面的兜底 */
  }
  if (id) {
    try {
      return Session.load(id);
    } catch {
      /* 会话被删了：退回"最近更新的顶层会话" */
    }
  }
  // 首启/旧版本没有打点文件时的兜底：取最近更新的顶层会话。
  // 只在没有打点（或打点指向的会话被删）时走到这里一次。
  const rows = Session.list().filter((row) => !row.parent && !(row.depth && row.depth > 0));
  for (const row of rows) {
    try {
      return Session.load(row.id);
    } catch {
      /* 跳过坏文件 */
    }
  }
  return undefined;
}

/**
 * 后台任务完成通知的待投递队列。
 *
 * 为什么需要"总是投给当前 agent"：job 的 onJobFinish 回调是在创建 job 的那一轮里
 * 闭包注册的。如果它继续引用"那一轮的 agent"，而那一轮已经结束、agent 闲置，
 * 通知会把这个**旧 agent 唤醒**；旧 agent 和当前 agent 共享同一条 Session，
 * 于是 user 消息会被写进当前运行的 tool_use 与 tool_result 之间（真实事故
 * 2026-12-03 22:07，真实 API 400：每个 tool_use 只能有一个 result）。
 *
 * 现在的规则：
 *   - 有运行中的 agent → 投给它（running 时只会入队，等下一个 preStep 领取）；
 *   - 没有 → 先排在这里，下一次 startRun 时用 preloadDelivery 塞进待准入队列，
 *     由那一轮的第一个 preStep 一起领取（不会就地开一轮和宿主抢会话）。
 */
const queuedJobNotices: string[] = [];
const MAX_QUEUED_JOB_NOTICES = 5;

function notifyJobFinished(text: string): void {
  if (currentRun) {
    void currentRun.agent.deliver(text, "job");
    return;
  }
  queuedJobNotices.push(text);
  while (queuedJobNotices.length > MAX_QUEUED_JOB_NOTICES) queuedJobNotices.shift();
}

/** 空闲唤醒失败时的回退队列（只在 startRun 因竞态抛错时用到）。 */
const staffPendingReports: string[] = [];
/**
 * 员工汇报 / 宿主通知：**leader 空闲时把它叫醒**，而不是永远排队。
 * 之前的实现是硬编码 `return false`（永远排队），而 `takePendingReports()` 只在
 * 「用户下一次 POST /api/run」时才被消费 —— 于是没人发消息，员工汇报就永远躺在队列里。
 * 实测：员工干完任务汇报，leader 会话毫无反应，看起来像"没被唤醒"。
 *
 * 现在按 leader 状态分两种：
 *   - **正在跑** → `deliver()` 入队，下个 preStep 领取（不打断当前轮，原有语义）；
 *   - **空闲** → 走 `startRun()`（和用户消息完全同一条路径：会话、审批、run/done 事件都齐）。
 *
 * 为什么空闲时不用 `deliver()`：`deliver()` 会直接 drive 一个**已存在的 agent**，
 * 绕过了 `currentRun` 的互斥与事件广播；紧接着用户点发送就会两个 drive 抢同一条会话
 * （2026-12-03 的真实 400 事故就是这个形状）。`startRun` 自带 `if (currentRun) throw`。
 */
function wakeLeaderWith(text: string, source: string, targetSessionId?: string): boolean {
  const currentId = currentRun?.session.id ?? activeSession?.id;
  // 员工被改绑到某个固定会话，而它不是当前 leader：不能为了投递切换用户正在看的会话，
  // 先落持久队列，等该会话下一次 startRun 用 preloadDelivery 注入。
  if (targetSessionId && targetSessionId !== currentId) {
    if (appendSessionReport(targetSessionId, text, source, SESSIONS_DIR)) {
      broadcast({
        type: "staff/report-queued",
        level: "info",
        sessionId: targetSessionId,
        message: `有一条员工汇报已排队，等会话 ${targetSessionId} 下一轮开始时注入。`,
      });
      return true;
    }
    // 队列写失败：宁可投给当前 leader，也不丢这条汇报
    broadcast({
      type: "notice",
      level: "warn",
      message: `定向汇报排队失败，已改投当前 leader（目标会话 ${targetSessionId}）。`,
    });
  }
  if (currentRun) {
    void currentRun.agent.deliver(text, source);
    return true;
  }
  // 空闲：开一轮真正的 run（readonly 是安全默认，和定时任务一致）
  void startRun(text, "readonly", [], false, source).catch((err: unknown) => {
    // 竞态（刚好有人同时点了发送）：回落成排队，不丢消息
    staffPendingReports.push(text);
    broadcast({
      type: "notice",
      level: "warn",
      message: `唤醒 leader 失败，消息已排队等下一轮：${err instanceof Error ? err.message : String(err)}`,
    });
  });
  return true;
}


/**
 * 活动会话：`/api/run` 优先复用它（同一会话多轮追加），只有新建/切换时才变。
 * 运行结束**不**清空 —— 刷新页面要能靠它接回同一个会话。
 */
let activeSession: Session | undefined;
/** 会话纪元：每次新建/切换/删除活动会话 +1，前端用它丢弃过期的 reset 广播。 */
let sessionEpoch = 0;

/**
 * 最后一次**人工活动**的时刻（毫秒，本进程）。
 *
 * 用途：定时任务标了 requireIdle 时，宿主据此判断"用户是不是离开了"。
 * 只记人工动作（发消息 / 回答提问 / 手动停止 / Web 页面在场心跳），**不记**定时任务
 * 自己触发的运行 —— 否则定时任务会把自己的运行当成"用户还活跃"，从此再也不触发（自我饿死）。
 *
 * 注意它是**本进程**视角：用户可能正在另一个入口（CLI / 另一个 Web 宿主）干活。
 * 所以判定空闲时必须和 core/human-activity.ts 的跨进程打点取较新者，见 idleForMs()。
 */
let lastHumanInputAt = Date.now();
/** 定时任务专用会话：sessionKey → 会话 id（本进程缓存；跨重启的真相在任务的 lastSessionId 里）。 */
const scheduledSessions = new Map<string, string>();

/** 记一次人工活动：本进程内存 + 跨进程打点。 */
function touchHumanInput(kind: string): void {
  lastHumanInputAt = Date.now();
  markHumanActivity(kind);
}

let lastMeter: ReturnType<Agent["meterReport"]> | undefined;
let lastBreakdown: ReturnType<Agent["contextBreakdown"]> | undefined;
let lastSteps = 0;
let lastTurns = 0;

/** 切走会话时把"这一轮的影子状态"清掉，避免旧会话的计量/子代理/迟到回答跟到新会话。 */
function clearRunView(): void {
  lastRun = undefined;
  lastMeter = undefined;
  lastBreakdown = undefined;
  lastSteps = 0;
  lastTurns = 0;
  agentStates.clear();
}

/** 提问状态一律**从日志折叠**（不问通道，也不看内存）。 */
function questionStateOf(session: Session | undefined) {
  return session ? foldQuestions(session.log) : { active: [], settled: [] };
}

// ─────────────────────── 会话索引（侧栏列表） ───────────────────────
//
// 为什么不直接调 `Session.list()`：它会把 sessions/ 下**每个**文件整份读一遍
// （现在 1500+ 个文件 / 5MB+，实测 1.2s），而它跑在主 HTTP 线程上，会把 SSE 卡住。
// 这里做一份"按 mtime:size 认版本"的索引：没变的文件不重读，只在启动和 TTL 到期时
// 全量校正一次；运行中不做全量（等这轮结束再校正），保证事件流不被拖慢。

interface SessionSummary {
  id: string;
  model: string;
  updatedAt: string;
  events: number;
  preview: string;
  createdAt: string;
  /** 子代理会话带 parent/depth；侧栏只列顶层会话 */
  parent?: string;
  depth?: number;
  /** 用户起的名字（`sessions/index.json` 里的标注） */
  title?: string;
  /** 已归档：从主列表隐藏，只在"已归档"里出现 */
  archived?: boolean;
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_INDEX_TTL_MS = 20_000;
const SESSION_LIST_LIMIT = 60;

const sessionIndex = new Map<string, { key: string; summary: SessionSummary }>();
let sessionIndexAt = 0;

/** 会话 id → 磁盘路径。**校验放这里**：id 来自 HTTP，拼路径前必须挡住 ../ 之类。 */
function sessionPathOf(id: string): string {
  if (!SESSION_ID_RE.test(id)) throw new Error("会话 id 不合法");
  const file = sessionActivePath(id);
  if (path.resolve(path.dirname(file)) !== path.resolve(SESSIONS_DIR)) throw new Error("会话 id 不合法");
  return file;
}

function summarizeSession(id: string, _file: string, _updatedAt: string, key: string): { key: string; summary: SessionSummary } | undefined {
  const files = sessionLogPaths(id);
  if (files.length === 0) return undefined;
  let meta: { id?: string; model?: string; cwd?: string; createdAt?: string; parent?: string; depth?: number } | undefined;
  let events = 0;
  let preview = "";
  let updatedAt = 0;
  for (const file of files) {
    try {
      updatedAt = Math.max(updatedAt, fs.statSync(file).mtimeMs);
      const lines = readEventLines(file);
      events += lines.length;
      if (!meta) meta = lines[0]?.data.meta as typeof meta;
      if (!preview) {
        for (const raw of lines) {
          if (raw.type !== "user/message") continue;
          const msg = raw.data.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
          const text = (msg?.content ?? [])
            .filter((b) => b.type === "text")
            .map((b) => b.text ?? "")
            .join(" ");
          if (text) {
            preview = text;
            break;
          }
        }
      }
    } catch {
      continue;
    }
  }
  if (!meta?.id) return undefined;
  return {
    key,
    summary: {
      id: meta.id,
      model: meta.model ?? "?",
      updatedAt: new Date(updatedAt).toISOString(),
      events,
      preview: preview.slice(0, 120),
      createdAt: meta.createdAt ?? new Date(updatedAt).toISOString(),
      ...(meta.parent ? { parent: meta.parent } : {}),
      ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
    },
  };
}

function refreshSessionIndex(full: boolean): void {
  if (!fs.existsSync(SESSIONS_DIR)) {
    sessionIndex.clear();
    sessionIndexAt = Date.now();
    return;
  }
  let names: string[];
  try {
    names = fs
      .readdirSync(SESSIONS_DIR)
      .filter((name) => name.endsWith(".jsonl") && !isSealedSegmentName(name));
  } catch {
    return;
  }
  const seen = new Set<string>();
  for (const name of names) {
    const id = name.slice(0, -".jsonl".length);
    if (!SESSION_ID_RE.test(id)) continue; // 不是会话文件（或名字怪），不进列表
    seen.add(id);
    const cached = sessionIndex.get(id);
    // 非全量时只补"索引里没有的新文件"；已有条目的变化留给 TTL 全量核对
    if (cached && !full) continue;
    const file = path.join(SESSIONS_DIR, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (cached && cached.key === key) continue;
    const entry = summarizeSession(id, file, new Date(stat.mtimeMs).toISOString(), key);
    if (entry) sessionIndex.set(id, entry);
    else sessionIndex.delete(id);
  }
  if (full) for (const id of [...sessionIndex.keys()]) if (!seen.has(id)) sessionIndex.delete(id);
  // 只有全量才重置 TTL；增量（只补新文件）不能把"该校正了"的时钟一直往后推
  if (full) sessionIndexAt = Date.now();
}

function rootSummaries(): SessionSummary[] {
  const ann = readAnnotations();
  return [...sessionIndex.values()]
    .map((entry) => withAnnotation(entry.summary, ann[entry.summary.id]))
    .filter((s) => !s.parent && !(s.depth && s.depth > 0));
}

/** 把用户标注（标题/归档）叠到摘要上。标注是旁挂状态，读不到就当没有。 */
function withAnnotation(s: SessionSummary, a: SessionAnnotation | undefined): SessionSummary {
  if (!a) return s;
  return {
    ...s,
    ...(a.title ? { title: a.title } : {}),
    ...(a.archived ? { archived: true } : {}),
  };
}

function listSessionSummaries(
  limit = SESSION_LIST_LIMIT,
  opts: { archived?: boolean; includeChildren?: boolean } = {},
): { sessions: SessionSummary[]; total: number; children: SessionSummary[]; childrenTotal: number } {
  const full = Date.now() - sessionIndexAt > SESSION_INDEX_TTL_MS;
  // 运行中不做全量扫盘：那是几百毫秒的同步 IO，会把正在流的事件卡住
  refreshSessionIndex(full && currentRun === undefined);
  const wantArchived = opts.archived === true;
  const roots = rootSummaries()
    .filter((s) => (wantArchived ? s.archived === true : s.archived !== true))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const sessions = roots.slice(0, limit);
  // 活动会话即使很旧也要在列表里（否则用户不知道自己在哪儿）—— 归档列表除外
  if (!wantArchived && activeSession && !sessions.some((s) => s.id === activeSession!.id)) {
    const active = sessionIndex.get(activeSession.id)?.summary;
    if (active) sessions.unshift(withAnnotation(active, readAnnotations()[active.id]));
  }
  // 子代理会话：默认不返回（侧栏只列顶层），带 includeChildren 时才给，避免白扫一遍
  let children: SessionSummary[] = [];
  if (opts.includeChildren) {
    const ann = readAnnotations();
    children = [...sessionIndex.values()]
      .map((entry) => withAnnotation(entry.summary, ann[entry.summary.id]))
      .filter((s) => Boolean(s.parent) || Boolean(s.depth && s.depth > 0))
      .filter((s) => s.archived !== true)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  return { sessions, total: roots.length, children, childrenTotal: children.length };
}

/** 运行期间/结束后手动盖一条索引：不用为了刷新侧栏去扫盘。 */
function touchSessionIndex(session: Session, preview?: string): void {
  const prev = sessionIndex.get(session.id)?.summary;
  let text = preview ?? prev?.preview ?? "";
  if (!text) {
    for (const event of session.log) {
      if (event.type !== "user/message") continue;
      const message = event.data.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
      text = (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join(" ");
      if (text) break;
    }
  }
  sessionIndex.set(session.id, {
    // 和磁盘 key 不同 → 下一次全量校正时会重读一遍（那时文件已经写完了）
    key: `live:${session.logLength}`,
    summary: {
      id: session.id,
      model: session.meta.model,
      updatedAt: new Date().toISOString(),
      events: session.logLength,
      preview: text.slice(0, 120),
      createdAt: session.meta.createdAt,
    },
  });
}

function dropSessionIndex(id: string): void {
  sessionIndex.delete(id);
}

/**
 * 附件存储（进程级单例）：和日志目录同级，gitignored。
 * 关闭时返回 undefined（read_file 遇到图片会明确报"没启用"）。
 */
let attachmentStore: AttachmentStore | undefined;
function bootAttachments(cwd: string): AttachmentStore | undefined {
  if (attachmentStore) return attachmentStore;
  const cfg = loadConfig();
  if (!cfg.attachments) return undefined;
  attachmentStore = new AttachmentStore({
    dir: path.join(cwd, "sessions", "attachments"),
    maxBytes: cfg.attachmentMaxBytes,
    maxDimension: cfg.attachmentMaxDimension,
  });
  setAttachmentStore(attachmentStore);
  return attachmentStore;
}

/**
 * 校验前端传来的图片元数据：形状对、数量对、对象真的在磁盘上。
 *
 * 注意它**不是**防伪造的边界：id/mediaType/bytes 三个字段都是前端给的，
 * 拿它去"验证它自己"永远成立。真正可信的是落盘那一刻（`/api/attach` 由服务端
 * 按魔数重新算 id 与尺寸）。这里只做三件事：
 *   1. 形状严格（id 必须是 64 位 sha256 十六进制 —— 顺便挡住 `../` 之类的路径拼接）；
 *   2. 用**服务端算出来的** id/bytes 去读盘（不采信前端给的 bytes 作为白名单）；
 *   3. 数量上限。
 */
function readIncomingImages(raw: unknown, cfg: ReturnType<typeof loadConfig>): ImageMeta[] {
  if (!cfg.attachments || raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("images 必须是数组");
  const store = bootAttachments(cfg.cwd);
  if (!store) throw new Error("这个部署没有启用图片附件");
  const IMAGE_ID_RE = /^[a-f0-9]{64}$/;
  const MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
  const images: ImageMeta[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") throw new Error("images 里有一项不是对象");
    const meta = item as Partial<ImageMeta>;
    if (typeof meta.id !== "string" || !IMAGE_ID_RE.test(meta.id)) {
      throw new Error("images 里有一项的 id 不是合法附件摘要（64 位 hex）");
    }
    if (typeof meta.mediaType !== "string" || !MEDIA_TYPES.has(meta.mediaType)) {
      throw new Error(`images 里有一项的 mediaType 不受支持：${String(meta.mediaType)}`);
    }
    if (typeof meta.bytes !== "number" || !Number.isFinite(meta.bytes) || meta.bytes <= 0) {
      throw new Error("images 里有一项缺少合法的 bytes");
    }
    // 读盘校验（长度/摘要对不上 = 附件不存在或被替换）。**以磁盘为准**：
    // load() 自己会核对 `bytes === 实际长度` 与 `sha256 === id`，前端填什么都不影响结论。
    store.load({ id: meta.id, mediaType: meta.mediaType as ImageMeta["mediaType"], bytes: meta.bytes });
    images.push(meta as ImageMeta);
  }
  if (images.length > cfg.attachmentMaxImagesPerMessage) {
    throw new Error(`图片太多：${images.length} > 单条上限 ${cfg.attachmentMaxImagesPerMessage}`);
  }
  return images;
}

async function startRun(
  task: string,
  policyName: string,
  images: ImageMeta[] = [],
  planMode = false,
  source = "user",
  forceNewSession = false,
): Promise<{ sessionId: string; fresh: boolean }> {
  if (currentRun) throw new Error("已有运行在进行，请先停止");

  const cfg = loadConfig({ policy: policyName });
  const emit = makeEmit();

  // 新一轮开始：清空回放缓冲（前端按 since 只补这一轮之后的新帧）
  history.length = 0;

  // 同一会话多轮追加：有活动会话就接着写，没有才新建。
  // 只有宿主（定时任务）明确要求换会话时才强制新建。
  const fresh = forceNewSession || activeSession === undefined;
  const session = fresh ? Session.create({ model: cfg.model, cwd: cfg.cwd }) : activeSession!;
  // 中断修复只在"这一步真的要往日志里写"时做。Session.load（/history、/select）只读，
  // 否则另一个进程正在跑的会话会被误判成"中断"，读方补写合成结果 → 日志出现重复 seq。
  const repaired = fresh ? 0 : session.repairInterruptedTail();
  if (fresh) sessionEpoch++;
  activeSession = session;
  // 人工发起的一轮：记下"用户最后使用的会话"（定时任务 target=this_session 靠它找回）。
  // 定时任务自己（source=schedule）不记 —— 否则自检会把自检会话当成用户当前会话。
  if (source === "user") rememberActiveSession(session);
  touchSessionIndex(session, fresh ? task : undefined);
  if (planMode) appendPlanMode(session, { active: true });
  agentStates.clear();

  // 会话选定的第一时间广播（早于其余 notice）：页面靠 fresh 决定"清屏还是接着显示"。
  // 之前这里广播的是 reset，会把同一会话上一轮已渲染的历史擦掉。
  emit("session/start", {
    sessionId: session.id,
    model: cfg.model,
    policy: cfg.policy,
    cwd: cfg.cwd,
    fresh,
    epoch: sessionEpoch,
  });
  if (repaired > 0) {
    emit("notice", { level: "warn", message: `上次运行中断，已补 ${repaired} 条缺失的工具结果` });
  }

  // 项目规则 + 技能目录（每次运行重新发现：改文件下一步就生效）
  const instructions = cfg.instructions ? new InstructionSet({ cwd: cfg.cwd, maxChars: cfg.instructionsMaxChars }) : undefined;
  const skillSet = cfg.skills ? discoverSkills({ cwd: cfg.cwd }) : { skills: [], problems: [] };
  const mcpCatalogs = mcp.pendingLoaders.map((loader) =>
    formatMcpCatalog(loader.serverName, loader.infos, loader.catalogDescriptionMaxLength),
  );
  // 长期记忆：**只有 L3 常驻上下文**，L2/L1 按需检索（见 core/memory.ts 头注释）
  const memoryDir = cfg.memoryDir ? path.resolve(cfg.cwd, cfg.memoryDir) : MEMORY_DIR;
  const memorySource = {
    render: (): string => buildL3Block({ dir: memoryDir, maxChars: cfg.memoryL3MaxChars })?.text ?? "",
  };
  const preamble = () =>
    buildPreamble({
      ...(instructions ? { instructions } : {}),
      skills: skillSet.skills,
      mcpCatalogs,
      ...(cfg.memory ? { memory: memorySource } : {}),
    });
  for (const problem of skillSet.problems) {
    broadcast({ type: "notice", level: "warn", message: `技能被跳过：${problem.path} —— ${problem.reason}` });
  }
  broadcast({
    type: "notice",
    level: "info",
    message: `规则 ${instructions?.sources.length ?? 0} 份 · 技能 ${skillSet.skills.length} 个${instructions?.sources.length ? `（${instructions.sources.map((s) => `${s.display} ${s.chars} 字符`).join("、")}）` : ""}`,
  });

  // 持久目标：每次运行一个新的"续行武装"表（进程本地；新运行默认不武装）
  const goalRuntime = new GoalRuntime();
  const baseTools = (s: Session) => {
    const reg = defaultRegistry({
      shell: true,
      ...((s.meta.depth ?? 0) === 0
        ? {
            // 完成通知**不绑定当前这一轮的 agent**：统一投给"通知到达时正在跑的 agent"，
            // 见 notifyJobFinished 的注释（旧 agent 被唤醒会写坏会话）。
            onJobFinish: (job: Parameters<typeof formatJobNotification>[0], tail: string) =>
              notifyJobFinished(formatJobNotification(job, tail)),
          }
        : {}),
      shellPersistent: cfg.shellPersistent,
      shellJobs: cfg.shellJobs,
      shellProfile: cfg.shellProfile,
      cwd: cfg.cwd,
    });
    reg.add(createAnchorTool(s)).add(createRetractAnchorTool(s));
    if (cfg.todo) reg.add(createTodoTool(s, { allowParallelInProgress: cfg.todoAllowParallelInProgress, emit }));
    if (cfg.planMode) reg.add(createExitPlanModeTool(s, { approvals, emit }));
    // 定时任务：Host 级（只有 Web 宿主注册；工具本身不触发，靠调度循环）
    for (const tool of createScheduleTools({ store: scheduleStore, deliver: deliverScheduledTask, emit })) reg.add(tool);
    if (cfg.goal) {
      for (const tool of createGoalTools(s, {
        runtime: goalRuntime,
        defaultMaxRounds: cfg.goalDefaultMaxRounds,
        blockedAfterRounds: cfg.goalBlockedAfterRounds,
        emit,
      })) {
        reg.add(tool);
      }
    }
    if (skillSet.skills.length > 0) reg.add(createSkillTool({ skills: skillSet.skills, emit }));
    // 记忆工具：只要开了记忆就注册（空库时它们自己会说"还没有沉淀"）
    if (cfg.memory) {
      for (const tool of createMemoryTools({ dir: memoryDir })) reg.add(tool);
    }
    if (cfg.craft) {
      for (const tool of createCraftTools({ dir: memoryDir })) reg.add(tool);
    }
    /**
     * 联网工具：**必须放在 baseTools 里，不能只加给根 agent。**
     *
     * 曾经的 bug：这两个工具只注册到根注册表，而子代理是用 `baseTools(session)` 装配的，
     * 于是子代理**永远拿不到联网能力** —— 表现为"让它去调研，它只会一遍遍 list_dir"。
     * 同时 `ask_user` 也别只给根 agent：子代理需要拍板时同样该能问。
     *
     * 注意 `session: s`：每个子代理的 `web_fetch` 要检查**它自己**对话里出现过哪些 URL。
     */
    if (cfg.webSearch || cfg.webFetch) {
      const web = {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        session: s,
        emit,
        fetchMaxChars: cfg.webFetchMaxChars,
        searchMaxUses: cfg.webSearchMaxUses,
      };
      if (cfg.webSearch) reg.add(createWebSearchTool(web));
      if (cfg.webFetch) reg.add(createWebFetchTool(web));
    }
    for (const tool of mcp.tools) reg.add(tool);
    for (const loader of mcp.pendingLoaders) {
      reg.add(
        createMcpLoaderTool({
          serverName: loader.serverName,
          client: loader.client,
          infos: loader.infos,
          risk: loader.risk,
          ...(loader.timeoutMs !== undefined ? { timeoutMs: loader.timeoutMs } : {}),
          ...(loader.breaker ? { breaker: loader.breaker } : {}),
          maxDescLen: loader.catalogDescriptionMaxLength,
          emit,
          loaded: () => reg.list().map((tool) => tool.name),
          register: (tool) => {
            try {
              reg.add(tool);
              return { ok: true };
            } catch (err) {
              return { ok: false, reason: err instanceof Error ? err.message : String(err) };
            }
          },
        }),
      );
    }
    // 长期员工（staff_*）：只给主级注册；员工自己的工具面在 staff/assemble.ts 里装配。
    if ((s.meta.depth ?? 0) === 0 && staffRuntime) {
      for (const tool of staffRuntime.leaderTools()) reg.add(tool);
      if (triggerService) {
        for (const tool of createTriggerTools(triggerService)) reg.add(tool);
      }
    }
    return reg;
  };

  const attachments = bootAttachments(cfg.cwd);
  const llm = new DeepSeekLlm({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    idleTimeoutMs: cfg.llmIdleTimeoutMs,
    ...(attachments ? { attachments } : {}),
  });
  // policy=ask 时用 Web 审批通道（真的会停下来等页面按钮）；readonly / allow / trust 自动放行
  const webApprovals =
    policyName === "ask"
      ? new WebApprovalChannel({ persistPath: path.join(SESSIONS_DIR, "approvals.json") })
      : undefined;
  const approvals = webApprovals ?? new AutoApproveChannel();
  // 提问通道和策略无关：readonly 下模型也可以问"你想要的方案是哪个"
  const webQuestions = cfg.askUser
    ? new WebQuestionChannel({ waitMs: cfg.askUserWaitMs })
    : undefined;

  // UI 有四档（readonly / ask / allow / trust）；只有 ask 需要审批通道
  const hub = new SubagentHub({
    llm,
    model: cfg.model,
    maxTokens: cfg.maxTokens,
    temperature: cfg.temperature,
    maxStepsPerTurn: cfg.maxStepsPerTurn,
    contextBudget: cfg.contextBudget,
    compactThreshold: cfg.compactThreshold,
    compactKeepLast: cfg.compactKeepLast,
    repeatThresholds: cfg.repeatThresholds,
    repeatPreviewChars: cfg.repeatPreviewChars,
    retryPolicy: { maxRetries: cfg.llmMaxRetries, baseDelayMs: cfg.llmRetryBaseDelayMs, maxDelayMs: cfg.llmRetryMaxDelayMs },
    runtimeContext: cfg.runtimeContext,
    planModeStrict: cfg.planModeStrict,
    // 子代理的写边界必须和主 agent 同源；不传就等于库层默认的 danger-full-access
    sandbox: {
      mode: cfg.sandboxMode,
      workspaceRoot: cfg.cwd,
      additionalWritableRoots: cfg.additionalWritableRoots,
      shellSandbox: cfg.sandboxShell,
    },
    policyName,
    maxParallelToolCalls: cfg.maxParallelToolCalls,
    baseTools,
    systemPrompt: () => defaultSystemPromptRegistry({ images: cfg.attachments, browser: cfg.browserUse.enabled }),
    preamble,
    policy: policyByName(cfg.policy, cfg.cwd),
    approvals,
    emit,
    maxDepth: 1,
    maxConcurrent: 8,
    review: cfg.subagentReview,
    reportMaxChars: cfg.subagentReportChars,
  });

  const registry = baseTools(session);
  const agent = new Agent({
    id: "lead",
    model: cfg.model,
    maxTokens: cfg.maxTokens,
    temperature: cfg.temperature,
    session,
    llm,
    registry,
    breaker: new Breaker({
      name: "llm",
      failureThreshold: cfg.breakerThreshold,
      cooldownMs: cfg.breakerCooldownMs,
    }),
    systemPrompt: defaultSystemPromptRegistry({ images: cfg.attachments, browser: cfg.browserUse.enabled }),
    preamble,
    // 记忆蒸馏：压缩把原文遮起来的那一刻，顺手蒸馏成 L1 候选（异步，不拖慢这一轮）
    ...(cfg.memory && cfg.memoryDistillOnCompact
      ? {
          onCompacted: (info: { session: Session; shadowedSeqs: number[]; regions: number }) => {
            const distillMessages: Message[] = [];
            for (const seq of info.shadowedSeqs) {
              const event = info.session.log[seq];
              if (!event) continue;
              const m = info.session.deriveEventMessage(event);
              if (m) distillMessages.push(m);
            }
            if (distillMessages.length === 0) return;
            void distill({
              messages: distillMessages,
              sourceSeqs: [
                {
                  session: info.session.id,
                  start: info.shadowedSeqs[0],
                  end: info.shadowedSeqs[info.shadowedSeqs.length - 1],
                },
              ],
              llm,
              model: cfg.model,
              dir: memoryDir,
              role: "team",
              autoL2: cfg.memoryAutoL2,
              l2MinFacts: cfg.memoryL2MinFacts,
              emit,
            }).catch((err: unknown) => {
              broadcast({
                type: "notice",
                level: "warn",
                message: `记忆蒸馏失败（不影响对话）：${err instanceof Error ? err.message : String(err)}`,
              });
            });
          },
        }
      : {}),
    runner: new ToolExecutor(registry, {
      maxParallelToolCalls: cfg.maxParallelToolCalls,
      emit,
    }),
    policy: policyByName(cfg.policy, cfg.cwd),
    approvals,
    emit,
    maxStepsPerTurn: cfg.maxStepsPerTurn,
    contextBudget: cfg.contextBudget,
    compactThreshold: cfg.compactThreshold,
    compactKeepLast: cfg.compactKeepLast,
    pruneThreshold: cfg.toolResultPruneThreshold,
    pruneHeadChars: cfg.pruneHeadChars,
    pruneTailChars: cfg.pruneTailChars,
    repeatThresholds: cfg.repeatThresholds,
    repeatPreviewChars: cfg.repeatPreviewChars,
    retryPolicy: { maxRetries: cfg.llmMaxRetries, baseDelayMs: cfg.llmRetryBaseDelayMs, maxDelayMs: cfg.llmRetryMaxDelayMs },
    runtimeContext: cfg.runtimeContext,
    planModeStrict: cfg.planModeStrict,
    leadCoordinator: cfg.leadCoordinator,
    sandbox: {
      mode: cfg.sandboxMode,
      workspaceRoot: cfg.cwd,
      additionalWritableRoots: cfg.additionalWritableRoots,
      shellSandbox: cfg.sandboxShell,
    },
    policyName,
  });

  registry.add(createSubagentTool(hub, agent, "subagent"));
  registry.add(createSubagentTool(hub, agent, "subagent_fork"));
  registry.add(createSendMessageTool(hub));
  registry.add(createInterruptAgentTool(hub));
  // 答案以结构化 JSON 进工具结果，状态由日志投影折叠（不再落审计事件）
  if (webQuestions) {
    registry.add(createAskUserTool({ channel: webQuestions, emit, waitMs: cfg.askUserWaitMs }));
  }
  // 联网工具已经在 baseTools 里注册过了（见那里的注释：子代理也要能联网）。
  // 这里**不能再注册一次** —— ToolRegistry.add 遇到重名会直接抛，启动即崩。
  // 顺带修掉一个旧 bug：这两行原来被错误地嵌在 `if (webQuestions)` 块里，
  // 于是没有提问通道的场景（例如某些非交互装配）连 web_search 都没有。
  registry.add(
    createWorkflowTool({
      hub,
      owner: agent,
      emit,
      limits: {
        maxConcurrent: cfg.workflowMaxConcurrent,
        maxAgents: cfg.workflowMaxAgents,
        tokensPerAgent: cfg.workflowTokensPerAgent,
        timeoutMs: cfg.workflowTimeoutMs,
      },
      // UI 里 workflow 直接放行：计划已经推到页面上了
      confirm: async () => ({ approved: true, reason: "web 界面已展示计划" }),
    }),
  );

  const controller = new AbortController();
  agent.setSignal(controller.signal);
  const run: RunState = {
    controller,
    session,
    agent,
    emit,
    startedAt: Date.now(),
    ...(webApprovals ? { approvals: webApprovals } : {}),
    ...(webQuestions ? { questions: webQuestions } : {}),
  };
  currentRun = run;
  lastRun = run;
  // 离线期间积压的后台任务通知：预置进本轮待准入队列（由第一个 preStep 一起领取）。
  // 不能直接 deliver —— agent 还没开始 run，deliver 会就地开一轮，和下面启动的这轮抢会话。
  for (const text of queuedJobNotices.splice(0, queuedJobNotices.length)) {
    agent.preloadDelivery(text, "job");
  }
  // 员工在 leader 空闲期间送达的汇报：和后台任务通知走同一条 preload 通道（不额外开轮）。
  // 这里包含两类：员工自己的 pendingReports（它判定"leader 忙"时排的），
  // 以及 wakeLeaderWith 在竞态下回落的 staffPendingReports。
  for (const text of staffRuntime?.takePendingReports() ?? []) {
    agent.preloadDelivery(text, "staff");
  }
  // 定向到本会话、但送达时它还不是活动会话的员工汇报：从持久队列取出，一起预置。
  for (const text of takeSessionReports(session.id, SESSIONS_DIR)) {
    agent.preloadDelivery(text, "staff");
  }
  for (const text of staffPendingReports.splice(0, staffPendingReports.length)) {
    agent.preloadDelivery(text, "staff");
  }

  // 后台跑，不阻塞 HTTP 响应
  void (async () => {
    try {
      const reason = cfg.goal
    ? (
        await driveToGoal(agent, session, goalRuntime, task, {
          emit,
          maxRoundsPerRun: cfg.goalMaxRoundsPerRun,
          ...(images.length > 0 || source !== "user" ? { firstOptions: { images, source } } : {}),
        })
      ).reason
    : await agent.run(task, { images, source });
      await hub.idle();
      lastMeter = agent.meterReport;
      lastBreakdown = agent.contextBreakdown;
      lastSteps = agent.stats.steps;
      lastTurns = agent.stats.turns;
      // max_tokens 截断时页面要看得见原因（否则就是"突然不动了"）
      if (reason.kind === "max-tokens") {
        broadcast({
          type: "notice",
          level: "warn",
          message: `本轮输出被 max_tokens=${cfg.maxTokens} 截断，已强制收轮；可在 config.json 调大 maxTokens`,
        });
      }
      emit("run/done", { reason: reason.kind, turns: agent.stats.turns, steps: agent.stats.steps });
    } catch (err) {
      emit("run/error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      // 运行结束：还在 await 的审批/前台等待要清场（避免悬挂）。
      // **但已超时的提问留着** —— 迟到回答还能把 agent 唤醒一轮。
      run.approvals?.denyAll("运行已结束");
      run.questions?.cancelAll("运行已结束，没有人回答这个问题");
      const wasCurrent = currentRun === run;
      if (wasCurrent) currentRun = undefined;
      // 侧栏要看到最新的事件数/预览；运行结束后手动盖一条索引，不用扫盘
      touchSessionIndex(session);
      // 当前轮结束后，自动提交运行期间排队的用户消息（只 peek，不先删除；
      // 启动成功才移除，避免被 stop/切换清空后还“启动幽灵消息”或被并发抢走丢失）。
      if (wasCurrent && queuedTurns.length > 0) {
        const next = queuedTurns[0]!;
        broadcast({ type: "notice", level: "info", message: `开始处理排队消息（排队 ${queuedTurns.length} 条）` });
        setTimeout(() => {
          if (!queuedTurns.includes(next)) return; // stop/切换已清空
          void startRun(next.text, next.policy, next.images, next.planMode)
            .then(() => {
              const idx = queuedTurns.indexOf(next);
              if (idx >= 0) queuedTurns.splice(idx, 1);
            })
            .catch((err) => {
              broadcast({
                type: "notice",
                level: "error",
                message: `排队消息启动失败（保留在队首，下一轮再试）：${err instanceof Error ? err.message : String(err)}`,
              });
            });
        }, 0);
      }
    }
  })();

  return { sessionId: session.id, fresh };
}

// ─────────────────────── HTTP ───────────────────────

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
};

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}

/**
 * 同源 / 非浏览器守卫（**CSRF**）。
 *
 * 之前的态度是"服务只绑 127.0.0.1，所以只有本机能访问"。问题是**浏览器就是本机**：
 * 任意网页都能让本机浏览器对 127.0.0.1 发跨站 POST（`no-cors` 也能发，
 * 只是读不到响应），于是 `/api/run` 可以被别的网页凭空点着一轮 agent。
 *
 * 三条都是浏览器会自动带上的事实，不需要服务端存 token：
 *   1. `Origin`：跨站请求一定带、且是我们自己的地址才放行（脚本/curl 不带，放行）；
 *   2. `Sec-Fetch-Site`：Chromium/Firefox 会标 `cross-site` / `same-site`，直接拒；
 *   3. `Host`：防 DNS rebinding（一个域名解析到 127.0.0.1 时 Host 不是本机名）。
 *
 * 目标不是认证（本来就没有多用户），是"只有本页面能驱动本服务"。
 */
const SELF_HOSTS = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);
const SELF_ORIGINS = new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`]);

/** 会改变状态的 HTTP 方法要过这道门。 */
function isSameOriginRequest(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "" && !SELF_ORIGINS.has(origin)) return false;
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
  const host = req.headers.host;
  if (typeof host === "string" && host !== "" && !SELF_HOSTS.has(host.toLowerCase())) return false;
  return true;
}

/** 表单能发出来的三种"简单内容类型"一律拒（CSRF 的经典载体）；JSON 与无 body 放行。 */
function isSimpleFormContentType(req: http.IncomingMessage): boolean {
  const raw = req.headers["content-type"];
  if (typeof raw !== "string") return false;
  const type = raw.split(";")[0]!.trim().toLowerCase();
  return type === "application/x-www-form-urlencoded" || type === "multipart/form-data" || type === "text/plain";
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

/** 记忆看板的数据层：按当前配置解析 memoryDir，员工列表跟随 Host 运行时。 */
function memoryApi() {
  const cfg = loadConfig();
  const memoryDir = cfg.memoryDir ? path.resolve(cfg.cwd, cfg.memoryDir) : MEMORY_DIR;
  return createMemoryApi({
    memoryDir,
    sessionsDir: SESSIONS_DIR,
    employees: () =>
      staffRuntime
        ? staffRuntime.list()
        : readStaffRegistry().employees.map((e) => ({ ...e, status: "offline" as const })),
  });
}

// ─────────────────────── 定时任务（Host 级） ───────────────────────

const scheduleStore = new ScheduleStore(path.join(loadConfig().cwd, "sessions", "schedules.json"));

/** 到期投递：this_session 优先投给正在跑的 agent，否则新开一轮（readonly 安全默认）。 */
async function deliverScheduledTask(task: {
  prompt: string;
  target: string;
  id: string;
  sessionKey?: string;
  /** sessionKey 上次落到的会话（持久化在任务里；本进程缓存只是加速） */
  lastSessionId?: string;
}): Promise<void> {
  // target=this_session：追加到"用户最后一次人工使用的会话"。
  //
  // 不能再用 sessionKey 映射：那会把任务固定投到它自己开出来的会话里 ——
  // 用户看到的仍然是"自检在另一个会话"（2026-12-04 的反馈）。
  if (task.target === "this_session") {
    if (currentRun) {
      await currentRun.agent.deliver(task.prompt, "schedule");
      return;
    }
    // 宿主重启后 activeSession 是空的：从跨重启打点找回用户最后用的会话。
    const remembered = activeSession ?? loadRememberedSession();
    if (remembered) {
      activeSession = remembered;
      sessionEpoch++;
    }
    await startRun(task.prompt, "readonly", [], false, "schedule", false);
    return;
  }
  if (currentRun) throw new Error("已有运行在进行，定时任务排队等下一轮（本次不标记 fired）");

  // target=new：带 sessionKey 的任务固定追加到它自己的会话。
  //
  // 关键：映射必须**持久化在任务上**（lastSessionId），不能只放进程内存 ——
  // 宿主一重启内存映射就丢，下一次触发又新开一条会话（2026-12-03 的真实事故）。
  if (task.sessionKey) {
    const existingId = task.lastSessionId ?? scheduledSessions.get(task.sessionKey);
    if (existingId) {
      try {
        const existing = Session.load(existingId);
        activeSession = existing;
        sessionEpoch++;
        await startRun(task.prompt, "readonly", [], false, "schedule", false);
        scheduledSessions.set(task.sessionKey, existing.id);
        if (task.lastSessionId !== existing.id) {
          try {
            scheduleStore.update(task.id, { lastSessionId: existing.id });
          } catch {
            /* 任务可能刚被删除；下次触发会重新记录 */
          }
        }
        return;
      } catch {
        // 会话文件被删了：退回新开一条，并清掉映射（下面会重新记录）
        scheduledSessions.delete(task.sessionKey);
      }
    }
  }
  // 定时任务不是"用户正在聊的那条会话"：target 不是 this_session 时另起一个会话，
  // 免得把计划任务的内容追加进用户自己的对话历史里。
  const started = await startRun(task.prompt, "readonly", [], false, "schedule", task.target !== "this_session");
  if (task.sessionKey) {
    scheduledSessions.set(task.sessionKey, started.sessionId);
    try {
      scheduleStore.update(task.id, { lastSessionId: started.sessionId });
    } catch {
      /* 任务可能刚被删除；本进程缓存仍在 */
    }
  }
}

/**
 * 距最后一次人工活动的毫秒数（调度循环判空闲用）。
 *
 * 必须同时看**本进程**和**跨进程打点**：用户可能正用 CLI，而 Web 宿主只知道自己
 * 这边的最后输入 —— 2026-12-03 21:18 就是这样把"用户还在 CLI 里干活"误判成
 * "已离开 30 分钟"，触发了空档自检并新开一条会话。
 */
function idleForMs(): number {
  return idleMsSince(lastHumanInputAt);
}

// ─────────────────────── 手动压缩 ───────────────────────

/** 同一时间只允许一次手动压缩（连点会两次改写 surface）。 */
let compacting = false;

/**
 * 手动压缩完成后刷新侧栏的上下文计量。
 *
 * 用估算值（messages + 上次的工具 schema 估算）：下一次真实请求成功时，TokenMeter
 * 会用 provider 返回的真实 usage 校准，这里只是让"红条"立刻反映压缩效果。
 */
function refreshMeterAfterCompaction(session: Session, budget: number): void {
  const meter = new TokenMeter(budget);
  const parts = meter.breakdown(session.deriveMessages(), []);
  const toolsTokens = lastBreakdown?.tools ?? 0;
  const total = parts.system + toolsTokens + parts.messages;
  lastBreakdown = { system: parts.system, tools: toolsTokens, messages: parts.messages, total };
  const prev = lastMeter ?? emptyMeter();
  lastMeter = {
    ...prev,
    budget,
    lastInput: total,
    peakInput: Math.max(Number(prev.peakInput) || 0, total),
    pressure: total / Math.max(1, budget),
  };
}

/** 手动压缩触发的记忆蒸馏（和 loop 的 onCompacted 同语义；失败只提示，不影响压缩）。 */
function distillAfterManualCompaction(
  session: Session,
  shadowedSeqs: number[],
  llm: DeepSeekLlm,
  cfg: ReturnType<typeof loadConfig>,
): void {
  const messages: Message[] = [];
  for (const seq of shadowedSeqs) {
    const event = session.log[seq];
    if (!event) continue;
    const m = session.deriveEventMessage(event);
    if (m) messages.push(m);
  }
  if (messages.length === 0) return;
  const memoryDir = cfg.memoryDir ? path.resolve(cfg.cwd, cfg.memoryDir) : MEMORY_DIR;
  const start = shadowedSeqs[0]!;
  const end = shadowedSeqs[shadowedSeqs.length - 1]!;
  void distill({
    messages,
    sourceSeqs: [{ session: session.id, start, end }],
    llm,
    model: cfg.model,
    dir: memoryDir,
    role: "team",
    autoL2: cfg.memoryAutoL2,
    l2MinFacts: cfg.memoryL2MinFacts,
    emit: (type, data) => broadcast({ type, ...data }),
  }).catch((err: unknown) => {
    broadcast({
      type: "notice",
      level: "warn",
      message: `记忆蒸馏失败（不影响压缩）：${err instanceof Error ? err.message : String(err)}`,
    });
  });
}

/** 宿主调度循环：每 20s 检查一次到期任务。 */
setInterval(() => {
  void tickSchedules(scheduleStore, deliverScheduledTask, {
    emit: (type, data) => broadcast({ type, ...data }),
    // 空闲判定：requireIdle 的任务只在用户离开后才跑
    idleForMs,
  }).catch((err) => {
    broadcast({
      type: "notice",
      level: "warn",
      message: `定时任务调度失败：${err instanceof Error ? err.message : String(err)}`,
    });
  });
}, 20_000);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const route = url.pathname;

  // CSRF 门（见 isSameOriginRequest 注释）：只挡会改状态的请求。
  // 必须在任何路由之前 —— 否则 /api/run 已经跑起来了再拒，等于没拒。
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (!isSameOriginRequest(req)) return json(res, 403, { error: "跨站请求被拒绝（只服务本页面）" });
    if (isSimpleFormContentType(req)) return json(res, 415, { error: "只接受 application/json" });
  }

  // 静态文件
  const asset = STATIC[route];
  if (req.method === "GET" && asset) {
    try {
      const body = fs.readFileSync(path.join(PUBLIC_DIR, asset.file));
      res.writeHead(200, { "content-type": asset.type, "cache-control": "no-store" });
      res.end(body);
    } catch (err) {
      res.writeHead(500);
      res.end(`读取 ${asset.file} 失败：${(err as Error).message}`);
    }
    return;
  }

  // SSE
  if (route === "/api/events" && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    const sinceRaw = url.searchParams.get("since");
    const since = sinceRaw !== null && sinceRaw.trim() !== "" ? Number(sinceRaw) : undefined;
    res.write(`data: ${JSON.stringify({ type: "hello", frameSeq })}\n\n`);
    // 页面打开 = 人在：刷新空闲计时（此后由页面可见心跳持续刷新）
    touchHumanInput("web:open");
    // 只补 since 之后的新帧：前端已经用 /api/sessions/history 重建了落盘历史，
    // 整段回放会重复；而完全不回放又会在"取历史 → 建连接"之间丢事件。
    for (const frame of history) {
      if (since !== undefined && Number.isFinite(since) && frame.f <= since) continue;
      res.write(frame.line);
    }
    clients.add(res);
    const ping = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        /* ignore */
      }
    }, 20_000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }

  // 状态
  if (route === "/api/state" && req.method === "GET") {
    const s = activeSession;
    const run = currentRun ?? lastRun;
    const anchors = s ? collectAnchors(s) : [];
    /** 任务清单从日志折叠（和诊断/提问同一个原则：状态可重算，不读内存） */
    const todos = s ? readTodos(s.log) : null;
    // 提问状态**从日志折叠**：不读通道内存、不读独立事件。
    // 页面刷新 / 进程重启后，同一个函数照样算得出来。
    const questions = questionStateOf(s);
    json(res, 200, {
      running: currentRun !== undefined,
      // sessionId / activeSessionId 是同一个值；保留两个名字是为了兼容旧前端调用方
      sessionId: s?.id ?? null,
      activeSessionId: s?.id ?? null,
      sessionMeta: s ? { id: s.id, model: s.meta.model, createdAt: s.meta.createdAt } : null,
      epoch: sessionEpoch,
      frameSeq,
      stats: s ? s.stats() : { logLength: 0, nodeCount: 0, derivedCount: 0, replaceGeneration: 0, shadowedEvents: 0, protectedNodes: 0 },
      steps: currentRun?.agent.stats.steps ?? lastSteps,
      turns: currentRun?.agent.stats.turns ?? lastTurns,
      meter: lastMeter ?? currentRun?.agent.meterReport ?? emptyMeter(),
      breakdown: lastBreakdown ?? currentRun?.agent.contextBreakdown ?? { system: 0, tools: 0, messages: 0, total: 0 },
      anchors,
      todos,
      goal: s ? readGoal(s.log) : null,
      planMode: s ? readPlanMode(s.log) : { active: false, updatedAt: "" },
      schedules: scheduleStore.list({ active: true }).slice(0, 10),
      todoCounts: todos ? countTodos(todos) : null,
      agents: [...agentStates.entries()].map(([name, state]) => ({ name, state })),
      approvals: (currentRun?.approvals?.list() ?? []).map((a) => ({
        ...a,
        rememberLabel: currentRun!.approvals!.describeScope(a).label,
      })),
      // 按投影给：active 里 state=open 是"还在等"，state=continued 是"超时了但仍可回答"
      questions,
      /** 有没有通道在等（UI 用它判断"能不能提交"，和"能不能答"是两件事） */
      answerable: run?.questions?.listForeground() ?? [],
      queuedTurns: queuedTurns.length,
    });
    return;
  }

  // ─────────────────────── 会话路由 ───────────────────────

  // 人工在场打点：页面可见时定时上报（见 public/app.js）。
  // 定时任务的 requireIdle 靠它判断"用户是不是真的离开了"：只刷新空闲计时，
  // 不改变任何会话状态；请求体里的 kind 只用于审计（heartbeat / input / visible / focus）。
  if (route === "/api/activity" && req.method === "POST") {
    let kind = "presence";
    try {
      const body = await readBody(req);
      if (typeof body.kind === "string" && body.kind.trim()) kind = body.kind.trim().slice(0, 32);
    } catch {
      /* body 无效也按心跳处理：它只刷新空闲计时 */
    }
    touchHumanInput(`web:${kind}`);
    return json(res, 200, { ok: true, idleMs: idleForMs() });
  }

  // 手动压缩：Web 侧栏「压缩」按钮。
  //
  // 和自动压缩共用 core/compaction.ts：LLM 生成检查点记录（compaction/summary）+
  // 一条带 replace 的 user/message 遮蔽旧节点。**日志只追加不删**，只是 surface 不再
  // 指向旧节点 —— 这就是"投影遮蔽历史"的设计，面板上的 日志/surface/投影 三个数
  // 会立刻体现：日志变长、surface 变短。
  if (route === "/api/compact" && req.method === "POST") {
    if (currentRun) {
      return json(res, 409, { error: "有运行正在进行：压缩会改写 surface，等这一轮结束或先停止再压" });
    }
    const session = activeSession;
    if (!session) return json(res, 409, { error: "当前没有活动会话：先在左侧选一个会话再压缩" });
    if (compacting) return json(res, 409, { error: "上一次压缩还没结束，请等它完成" });
    compacting = true;
    try {
      const cfg = loadConfig();
      const attachments = bootAttachments(cfg.cwd);
      const llm = new DeepSeekLlm({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        idleTimeoutMs: cfg.llmIdleTimeoutMs,
        ...(attachments ? { attachments } : {}),
      });
      // 单次摘要请求的 token 上限：按上下文预算取 15%（1M 预算 → 150k）。
      // 大会话整段几十万 token，直接一次塞给模型可能超上限/又贵又慢，所以分段滚动摘要。
      const chunkTokens = Math.max(20_000, Math.min(200_000, Math.floor(cfg.contextBudget * 0.15)));
      const result = await compactNow({
        session,
        keepLast: cfg.compactKeepLast,
        chunkTokens,
        summarizeOnce: (messages) =>
          llm.complete({
            model: cfg.model,
            system: COMPACTION_INSTRUCTION,
            messages,
            maxTokens: 4096,
          }),
        emit: (type, data) => {
          if (type !== "compaction/chunk") return;
          broadcast({
            type: "notice",
            level: "info",
            message: `压缩：正在摘要第 ${String(data.chunk ?? "?")}/${String(data.total ?? "?")} 段（≈${String(data.tokens ?? "?")} tokens）`,
          });
        },
      });

      if (!result.compacted) {
        return json(res, 200, {
          ok: true,
          compacted: false,
          reason: result.reason ?? "没有可压缩的区间",
          logLength: result.logLength,
          nodes: session.nodeCount,
        });
      }

      // 侧栏红条要立刻动，否则用户以为没生效（真实 usage 会在下一次请求时校准）
      refreshMeterAfterCompaction(session, cfg.contextBudget);
      // 记忆蒸馏：与自动压缩同一语义（配置开了才做；默认关）
      if (cfg.memory && cfg.memoryDistillOnCompact && result.shadowedSeqs && result.shadowedSeqs.length > 0) {
        distillAfterManualCompaction(session, result.shadowedSeqs, llm, cfg);
      }

      // 广播给所有页面：其它标签页也能看到"压缩发生了"（sysline 由前端渲染）
      broadcast({
        type: "compaction",
        manual: true,
        regions: result.regions,
        shadowed: result.shadowed ?? 0,
        tokensBefore: result.tokensBefore ?? 0,
        tokensAfter: result.tokensAfter ?? 0,
        logLength: result.logLength,
        nodeCount: session.nodeCount,
        protectedNodes: session.protectedSeqs.length,
      });
      return json(res, 200, {
        ok: true,
        compacted: true,
        regions: result.regions,
        shadowed: result.shadowed ?? 0,
        chunks: result.chunks,
        summaryChars: result.summaryChars ?? 0,
        tokensBefore: result.tokensBefore ?? 0,
        tokensAfter: result.tokensAfter ?? 0,
        logLengthBefore: result.logLengthBefore,
        logLength: result.logLength,
        nodesBefore: result.nodesBefore,
        nodesAfter: result.nodesAfter,
        protectedNodes: session.protectedSeqs.length,
      });
    } catch (err) {
      return json(res, 500, { error: `压缩失败：${err instanceof Error ? err.message : String(err)}` });
    } finally {
      compacting = false;
    }
  }

  // 列表：默认只列顶层会话（子代理会话在 sessions/ 里但不上侧栏），按更新时间倒序
  // includeChildren=1 时额外返回 children（子代理会话），供"展开子代理"用
  if (route === "/api/sessions" && req.method === "GET") {
    const archived = url.searchParams.get("archived") === "1";
    const includeChildren = url.searchParams.get("includeChildren") === "1";
    const raw = listSessionSummaries(undefined, {
      archived,
      includeChildren,
    });
    // 员工的会话不进普通会话列表（它们是"员工的工作记录"，走左侧员工区 / /api/staff）。
    const staffSessionIds = new Set(readStaffRegistry().employees.map((e) => e.sessionId));
    const sessions = raw.sessions.filter((s) => !staffSessionIds.has(s.id));
    const children = (raw.children ?? []).filter((s) => !staffSessionIds.has(s.id));
    return json(res, 200, {
      sessions,
      total: sessions.length,
      ...(includeChildren ? { children, childrenTotal: children.length } : {}),
      activeSessionId: activeSession?.id ?? null,
      running: currentRun !== undefined,
      epoch: sessionEpoch,
      frameSeq,
    });
  }

  // 员工列表（左侧员工区）：只读；员工由 leader 通过 staff_* 工具雇佣/派活/销毁。
  // 即使本宿主没启用 staff（例如员工是 CLI 里雇的），也把注册表里的人员列出来（离线只读可查看历史）。
  if (route === "/api/staff" && req.method === "GET") {
    const employees = staffRuntime
      ? staffRuntime.list()
      : readStaffRegistry().employees.map((e) => ({ ...e, status: "offline" as const }));
    return json(res, 200, { enabled: Boolean(staffRuntime), employees });
  }

  // 改员工汇报对象：target="active"（跟随当前会话）或具体主会话 id。
  if (route === "/api/staff/report-target" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, { error: "请求体不是合法 JSON" });
    }
    const name = String(body.name ?? "").trim();
    const target = String(body.target ?? "").trim();
    if (!name) return json(res, 400, { error: "name 不能为空" });
    if (staffRuntime) {
      const result = staffRuntime.rebind(name, target);
      if (!result.ok) return json(res, 400, { error: result.error });
      return json(res, 200, { ok: true, employee: result.employee });
    }
    // 没启用 staff 的宿主：直接改注册表（离线也只读列员工，但改绑仍要能落盘）
    const registry = readStaffRegistry();
    const employee = findStaffEmployee(registry, name);
    if (!employee) return json(res, 404, { error: `没有叫「${name}」的员工` });
    if (target && target !== "active" && target !== "current") {
      if (!SESSION_ID_RE.test(target)) return json(res, 400, { error: "会话 id 不合法" });
      if (registry.employees.some((e) => e.sessionId === target)) {
        return json(res, 400, { error: "不能指向员工自己的会话（会形成回环）" });
      }
      if (sessionLogPaths(target, SESSIONS_DIR).length === 0) {
        return json(res, 400, { error: `会话不存在：${target}` });
      }
    }
    const updated = updateStaffEmployee(
      employee.id,
      { reportTo: target && target !== "active" && target !== "current" ? target : undefined },
      SESSIONS_DIR,
    );
    if (!updated) return json(res, 500, { error: "更新注册表失败" });
    return json(res, 200, { ok: true, employee: updated });
  }

  // 任务板（右侧面板）：只读列表；任务的创建/取消由 leader 通过 task_* 工具完成。
  if (route === "/api/tasks" && req.method === "GET") {
    const tasks = taskStore?.list() ?? [];
    return json(res, 200, {
      enabled: Boolean(taskStore),
      tasks,
      counts: tasks.reduce<Record<string, number>>((acc, t) => {
        acc[t.status] = (acc[t.status] ?? 0) + 1;
        return acc;
      }, {}),
    });
  }

  // 触发层：最近事件 + 定时生产者（只读面板数据）
  if (route === "/api/triggers" && req.method === "GET") {
    return json(res, 200, {
      enabled: Boolean(triggerService),
      events: triggerService?.listEvents(50) ?? [],
      timers: triggerService?.listTimers() ?? [],
    });
  }

  // ─────────────────────── 记忆看板（只读 + L3/craft 写入） ───────────────────────
  if (route === "/api/memory/state" && req.method === "GET") {
    try {
      return json(res, 200, memoryApi().state(url.searchParams.get("scope") ?? undefined));
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (route === "/api/memory/l2" && req.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    try {
      return json(res, 200, memoryApi().scene(id));
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (route === "/api/memory/l1" && req.method === "GET") {
    try {
      return json(
        res,
        200,
        memoryApi().facts({
          ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
          ...(url.searchParams.get("scope") ? { scope: url.searchParams.get("scope")! } : {}),
          ...(url.searchParams.get("kind") ? { kind: url.searchParams.get("kind")! } : {}),
          ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
          ...(url.searchParams.get("limit") ? { limit: Number(url.searchParams.get("limit")) } : {}),
        }),
      );
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (route === "/api/memory/trace" && req.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    try {
      return json(res, 200, memoryApi().trace(id));
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (route === "/api/memory/l3" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, { error: "请求体不是合法 JSON" });
    }
    try {
      const result = memoryApi().saveL3({
        scope: body.scope ? String(body.scope) : "team",
        content: String(body.content ?? ""),
        ...(body.reason ? { reason: String(body.reason) } : {}),
      });
      if (!result.ok) return json(res, 400, { error: result.reason ?? "写入被拒绝" });
      broadcast({ type: "memory/changed", layer: "l3", scope: result.scope });
      return json(res, 200, { ok: true, chars: result.chars, scope: result.scope });
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (route === "/api/memory/craft" && req.method === "GET") {
    try {
      const api = memoryApi();
      const id = url.searchParams.get("id");
      if (id) {
        const entry = api.craftRead(id);
        return entry ? json(res, 200, { entry }) : json(res, 404, { error: `没有 id 为 ${id} 的沉淀条目` });
      }
      return json(
        res,
        200,
        api.craftList({
          ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
          ...(url.searchParams.get("kind") ? { kind: url.searchParams.get("kind")! } : {}),
          ...(url.searchParams.get("limit") ? { limit: Number(url.searchParams.get("limit")) } : {}),
        }),
      );
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (route === "/api/memory/craft" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, { error: "请求体不是合法 JSON" });
    }
    try {
      const result = memoryApi().craftSave({
        ...(body.id ? { id: String(body.id) } : {}),
        ...(body.kind ? { kind: String(body.kind) } : {}),
        title: String(body.title ?? ""),
        keywords: Array.isArray(body.keywords) ? (body.keywords as unknown[]).map((k) => String(k)) : [],
        body: String(body.body ?? ""),
      });
      if (!result.ok || !result.entry) return json(res, 400, { error: result.reason ?? "保存失败" });
      broadcast({ type: "memory/changed", layer: "craft", id: result.entry.id });
      return json(res, 200, { ok: true, entry: result.entry });
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 外部 webhook → 触发事件 → 任务（阶段 A）。必须带 token；默认拒绝（安全默认）。
  if (route.startsWith("/api/hooks/") && req.method === "POST") {
    if (!triggerService) return json(res, 404, { error: "触发层未启用（需要 staff.enabled 且 triggers.enabled）" });
    const expected = bootCfg.triggers.webhookToken;
    if (!expected) {
      return json(res, 401, {
        error: "webhook 未配置 token：请在 config.json 设 triggers.webhookToken 或环境变量 HARNESS_TRIGGER_TOKEN",
      });
    }
    const token = String(req.headers["x-trigger-token"] ?? url.searchParams.get("token") ?? "");
    if (token !== expected) return json(res, 401, { error: "token 不正确" });
    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: `body 不是合法 JSON：${err instanceof Error ? err.message : String(err)}` });
    }
    if (JSON.stringify(body ?? null).length > 256 * 1024) {
      return json(res, 413, { error: "body 太大（上限 256KB）" });
    }
    const result = triggerService.ingestWebhook(body);
    return json(res, 200, {
      ok: true,
      duplicate: result.duplicate,
      status: result.event.status,
      triggerId: result.event.id,
      ...(result.event.taskId ? { taskId: result.event.taskId } : {}),
      ...(result.event.reason ? { reason: result.event.reason } : {}),
    });
  }

  // 历史：页面刷新后重建整个会话（不切活动会话，GET 只读）
  if (route === "/api/sessions/history" && req.method === "GET") {
    const requested = String(url.searchParams.get("id") ?? "").trim();
    const target = requested || activeSession?.id;
    if (!target) return json(res, 400, { error: "缺少 id（当前也没有活动会话）" });
    if (!SESSION_ID_RE.test(target)) return json(res, 400, { error: "会话 id 不合法" });
    try {
      // 活动会话直接用内存里这份（刚跑完的日志还在，不用再读盘）
      const session = activeSession && activeSession.id === target ? activeSession : Session.load(target);
      // 只把"最近 15 轮"发给页面：日志本身不裁剪（真源必须完整），
      // 裁的是这次传输。会话变长后前端逐事件渲染会卡死，见 core/history-window.ts。
      const window = windowSessionHistory(session.log, {
        maxTurns: Number(url.searchParams.get("turns") ?? HISTORY_MAX_TURNS) || HISTORY_MAX_TURNS,
        maxEvents: HISTORY_MAX_EVENTS,
      });
      return json(res, 200, {
        id: session.id,
        events: window.events,
        // 前端据此显示"仅显示最近 N 轮"提示条 + 完整日志的位置
        window: {
          truncated: window.truncated,
          totalTurns: window.totalTurns,
          keptTurns: window.keptTurns,
          totalEvents: window.totalEvents,
          droppedEvents: window.droppedEvents,
          firstSeq: window.firstSeq,
          ...(window.reason ? { reason: window.reason } : {}),
        },
        frameSeq,
        epoch: sessionEpoch,
        session: { id: session.id, model: session.meta.model, createdAt: session.meta.createdAt },
        running: currentRun?.session.id === session.id,
      });
    } catch (err) {
      return json(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 新建：清空活动会话，下一次 /api/run 建新会话
  if (route === "/api/sessions/new" && req.method === "POST") {
    let nonce: string | undefined;
    try {
      const body = await readBody(req);
      nonce = typeof body.nonce === "string" ? body.nonce.slice(0, 64) : undefined;
    } catch {
      /* 无 body 也可以 */
    }
    if (currentRun) return json(res, 409, { error: "有运行正在进行，等它结束（或先停止）再新建会话" });
    activeSession = undefined;
    sessionEpoch++;
    clearQueuedTurns("新建会话");
    clearRunView();
    history.length = 0;
    broadcast({ type: "reset", reason: "new", epoch: sessionEpoch, activeSessionId: null, ...(nonce ? { nonce } : {}) });
    return json(res, 200, {
      ok: true,
      activeSessionId: null,
      epoch: sessionEpoch,
      frameSeq,
      ...(nonce ? { nonce } : {}),
    });
  }

  // 重命名：只改旁挂标注（会话日志一个字不动）
  if (route === "/api/sessions/rename" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    const id = String(body.id ?? "").trim();
    if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: "会话 id 不合法" });
    const title = body.title === undefined || body.title === null ? null : String(body.title);
    try {
      const ann = patchAnnotation(id, { title });
      broadcast({ type: "sessions/changed" });
      return json(res, 200, { ok: true, id, ...(ann.title ? { title: ann.title } : {}) });
    } catch (err) {
      return json(res, 500, { error: `保存标题失败：${err instanceof Error ? err.message : String(err)}` });
    }
  }

  // 归档：隐藏，但文件仍在（可在"已归档"里找回）
  if (route === "/api/sessions/archive" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    const id = String(body.id ?? "").trim();
    if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: "会话 id 不合法" });
    const archived = body.archived !== false;
    try {
      const ann = patchAnnotation(id, { archived });
      broadcast({ type: "sessions/changed" });
      return json(res, 200, { ok: true, id, archived: ann.archived === true });
    } catch (err) {
      return json(res, 500, { error: `归档失败：${err instanceof Error ? err.message : String(err)}` });
    }
  }

  // 切换：加载目标会话并返回完整日志，前端重放
  if (route === "/api/sessions/select" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    if (currentRun) return json(res, 409, { error: "有运行正在进行，等它结束（或先停止）再切换会话" });
    const id = String(body.id ?? "").trim();
    if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: "会话 id 不合法" });
    const nonce = typeof body.nonce === "string" ? body.nonce.slice(0, 64) : undefined;
    try {
      // 已经是它：不折腾内存（刷新页面会走这条），直接把日志交回去
      if (activeSession && activeSession.id === id) {
        return json(res, 200, {
          ok: true,
          id,
          events: windowSessionHistory(activeSession.log, { maxTurns: HISTORY_MAX_TURNS, maxEvents: HISTORY_MAX_EVENTS }).events,
          epoch: sessionEpoch,
          frameSeq,
          ...(nonce ? { nonce } : {}),
        });
      }
      const session = Session.load(id);
      activeSession = session;
      rememberActiveSession(session);
      sessionEpoch++;
      clearQueuedTurns("切换会话");
      clearRunView();
      touchSessionIndex(session);
      history.length = 0;
      broadcast({ type: "reset", reason: "select", epoch: sessionEpoch, activeSessionId: id, ...(nonce ? { nonce } : {}) });
      // 切会话同样只用最近窗口：大会话整份发过去会把页面卡死（见 core/history-window.ts）
      const selectedWindow = windowSessionHistory(session.log, {
        maxTurns: HISTORY_MAX_TURNS,
        maxEvents: HISTORY_MAX_EVENTS,
      });
      return json(res, 200, {
        ok: true,
        id,
        events: selectedWindow.events,
        window: {
          truncated: selectedWindow.truncated,
          totalTurns: selectedWindow.totalTurns,
          keptTurns: selectedWindow.keptTurns,
          totalEvents: selectedWindow.totalEvents,
          droppedEvents: selectedWindow.droppedEvents,
          firstSeq: selectedWindow.firstSeq,
          ...(selectedWindow.reason ? { reason: selectedWindow.reason } : {}),
        },
        epoch: sessionEpoch,
        frameSeq,
        session: { id: session.id, model: session.meta.model, createdAt: session.meta.createdAt },
        ...(nonce ? { nonce } : {}),
      });
    } catch (err) {
      return json(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 冷归档：把某会话已封存段 gzip 移入 archive/（不影响读取）
  if (route === "/api/sessions/archive" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    const id = String(body.id ?? "").trim();
    if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: "会话 id 不合法" });
    if (currentRun) return json(res, 409, { error: "有运行正在进行，等它结束再归档" });
    try {
      const session = Session.load(id);
      const result = session.archiveSegments();
      dropSessionIndex(id);
      broadcast({ type: "sessions/changed" });
      return json(res, 200, { ok: true, id, ...result });
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 章节化：从旧会话 handoff 开新会话（Continue-As-New）
  if (route === "/api/sessions/chapter" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    const id = String(body.id ?? "").trim();
    if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: "会话 id 不合法" });
    if (currentRun) return json(res, 409, { error: "有运行正在进行，等它结束再开新章节" });
    try {
      const source = Session.load(id);
      const chapter = Session.createChapter(source);
      dropSessionIndex(id);
      broadcast({ type: "sessions/changed" });
      return json(res, 200, { ok: true, id: chapter.id, chapterOf: id, events: chapter.logLength });
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 删除：删 sessions/<id>.jsonl；删的是活动会话就回欢迎态
  if (route === "/api/sessions" && req.method === "DELETE") {
    const id = String(url.searchParams.get("id") ?? "").trim();
    const nonce = url.searchParams.get("nonce") ?? undefined;
    if (currentRun) return json(res, 409, { error: "有运行正在进行，等它结束（或先停止）再删除会话" });
    if (!SESSION_ID_RE.test(id)) return json(res, 400, { error: "会话 id 不合法" });
    let file: string;
    try {
      file = sessionPathOf(id);
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    if (!fs.existsSync(file) && sessionLogPaths(id).length === 0) {
      return json(res, 404, { error: `会话不存在：${id}` });
    }
    try {
      // 删除真源的所有段 + manifest + 压缩台账；封存段不能留下成为孤文件
      for (const part of sessionLogPaths(id)) fs.rmSync(part, { force: true });
      fs.rmSync(file, { force: true });
      fs.rmSync(sessionManifestPath(id), { force: true });
      fs.rmSync(sessionLedgerPath(id), { force: true });
    } catch (err) {
      return json(res, 500, { error: `删除失败：${err instanceof Error ? err.message : String(err)}` });
    }
    dropSessionIndex(id);
    if (activeSession?.id === id) {
      activeSession = undefined;
      sessionEpoch++;
      clearQueuedTurns("删除当前会话");
      clearRunView();
      history.length = 0;
      broadcast({
        type: "reset",
        reason: "delete",
        epoch: sessionEpoch,
        activeSessionId: null,
        ...(nonce ? { nonce } : {}),
      });
    } else {
      broadcast({ type: "sessions/changed" });
    }
    return json(res, 200, {
      ok: true,
      deleted: id,
      activeSessionId: activeSession?.id ?? null,
      epoch: sessionEpoch,
      frameSeq,
      ...(nonce ? { nonce } : {}),
    });
  }

  // 计划模式：切换状态（激活后可带任务直接开跑；关闭作用于当前会话）
  if (route === "/api/plan" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const cfg = loadConfig();
      if (!cfg.planMode) return json(res, 400, { error: "计划模式未启用（planMode=false）" });
      const active = body.active === true;
      const task = String(body.task ?? "").trim();
      if (active && task) {
        const planPolicy = normalizePolicyName(String(body.policy ?? "readonly"));
        if (!planPolicy) {
          return json(res, 400, { error: "policy 只能是 readonly / ask / allow / trust" });
        }
        await startRun(task, planPolicy, [], true);
        return json(res, 200, { ok: true, started: true });
      }
      const session = activeSession;
      if (!session) return json(res, 409, { error: "还没有会话；请带 task 启动一次计划模式运行" });
      appendPlanMode(session, { active, ...(readPlanMode(session.log).plan ? { plan: readPlanMode(session.log).plan } : {}) });
      broadcast({ type: "plan/change", active });
      return json(res, 200, { ok: true, active });
    } catch (err) {
      return json(res, 409, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 附图上传：前端把剪贴板/文件读成 base64 传上来，这里校验并存成附件
  if (route === "/api/attach" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const store = bootAttachments(loadConfig().cwd);
      if (!store) return json(res, 400, { error: "这个部署没有启用图片附件（attachments=false）" });
      const meta = store.saveBase64(String(body.data ?? ""), {
        source: typeof body.name === "string" ? body.name : "paste",
      });
      return json(res, 200, { ok: true, image: meta });
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 回看附件（历史消息里的缩略图 / 点开大图）
  {
    const match = /^\/api\/attachment\/([a-f0-9]{64})$/.exec(route);
    if (match && req.method === "GET") {
      const store = bootAttachments(loadConfig().cwd);
      if (!store) return json(res, 404, { error: "附件未启用" });
      // 从磁盘按 id 找（扩展名由魔数决定，试探四个即可）
      for (const mediaType of ["image/png", "image/jpeg", "image/gif", "image/webp"] as const) {
        const file = path.join(store.dir, `${match[1]}.${mediaType === "image/jpeg" ? "jpg" : mediaType.split("/")[1]}`);
        if (fs.existsSync(file)) {
          res.writeHead(200, { "content-type": mediaType, "cache-control": "public, max-age=31536000, immutable" });
          res.end(fs.readFileSync(file));
          return;
        }
      }
      return json(res, 404, { error: "找不到这个附件" });
    }
  }

  // 启动
  if (route === "/api/run" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const task = String(body.task ?? "").trim();
      if (!task) return json(res, 400, { error: "task 不能为空" });
      // 人工发起：刷新空闲计时（定时任务的 requireIdle 靠它判断"用户回来了"）
      touchHumanInput("web:run");
      const policyName = normalizePolicyName(String(body.policy ?? "readonly"));
      if (!policyName) {
        return json(res, 400, { error: "policy 只能是 readonly / ask / allow / trust" });
      }
      const cfg = loadConfig({ policy: policyName });
      const images = readIncomingImages(body.images, cfg);
      const started = await startRun(task, policyName, images, body.planMode === true);
      return json(res, 200, { ok: true, sessionId: started.sessionId, fresh: started.fresh, epoch: sessionEpoch });
    } catch (err) {
      return json(res, 409, {
        error: err instanceof Error ? err.message : String(err),
        // 运行中再发任务有两种**正当**做法，前端要把选择摆给用户，而不是让消息悄悄消失
        hint: "要补充信息请用 /api/steer（会原样记入日志、让模型在下一步看到）；要打断请先 /api/stop",
      });
    }
  }

  // 运行中排队（默认路径）：不插进当前轮，当前轮结束后自动开下一轮。
  // 与 /api/steer 的区别：steer 会让模型在下一步看到（可能中途换题）；
  // queue 保证"当前执行视图"和"后续对话"分开，符合用户直觉。
  if (route === "/api/queue" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const text = String(body.task ?? "").trim();
      if (!text) return json(res, 400, { error: "task 不能为空" });
      const policyName = normalizePolicyName(String(body.policy ?? "readonly")) ?? "readonly";
      touchHumanInput("web:queue");
      const cfg = loadConfig({ policy: policyName });
      const images = readIncomingImages(body.images, cfg);
      const planMode = body.planMode === true;

      if (!currentRun) {
        const started = await startRun(text, policyName, images, planMode);
        return json(res, 200, { ok: true, started: true, ...started });
      }

      const open = questionStateOf(currentRun.session).active.filter((q) => q.state === "open");
      if (open.length > 0) {
        return json(res, 409, {
          error: "有提问正在等回答：请先回答它，不能把这句话排到下一轮",
          hint: "Web 页面会把输入框里的话当作提问答案",
        });
      }
      if (queuedTurns.length >= 5) {
        return json(res, 429, { error: "排队已满（最多 5 条），等当前轮结束或先停掉" });
      }
      queuedTurns.push({ text, policy: policyName, planMode, images });
      const position = queuedTurns.length;
      broadcast({ type: "notice", level: "info", message: `已排队（第 ${position} 条），当前执行结束后自动提交` });
      return json(res, 200, {
        ok: true,
        queued: true,
        position,
        hint: "当前轮结束后自动开下一轮，不会插进当前执行",
      });
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 运行中补充（steering）
  //
  // 设计原则（用户提出）：**事实可派生，发言必留痕**。
  // 用户运行期间补的话是"言语行为"，必须作为一等 user/message 事件落盘、一字不改；
  // 只有系统事实（时间/目录/策略）才可以每次请求临时派生、不进 surface。
  if (route === "/api/steer" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const text = String(body.task ?? "").trim();
      if (!text) return json(res, 400, { error: "task 不能为空" });
      touchHumanInput("web:steer");
      if (!currentRun) return json(res, 409, { error: "当前没有运行中的任务；请用 /api/run 直接开始" });
      // 有提问在**前台**等回答时，用户的话应该结束这次提问，而不是排进下一步。
      // 工具还在 await，steering 要等本步结束才被领取 —— 说"已补充"是骗人的。
      // 注意判据来自**日志投影**（open），不是通道内存：超时之后（continued）补充是合法的。
      const open = questionStateOf(currentRun.session).active.filter((q) => q.state === "open");
      if (open.length > 0) {
        return json(res, 409, {
          error: "有提问正在等回答：请用 /api/answer 回答它",
          hint: "你在输入框里说的话会作为该提问的答案（Web 页面已自动这样做）",
        });
      }
      // source 标成 user-steering：日志里能区分"用户插话"和"子代理通知"，且会给模型一句系统旁白
      void currentRun.agent.deliver(text, "user-steering");
      broadcast({ type: "notice", level: "info", message: `已补充（原样记入日志，模型下一步看到）：${text.slice(0, 80)}` });
      return json(res, 200, { ok: true, queued: true });
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 审批决定
  if (route === "/api/approve" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const id = String(body.id ?? "");
      const approved = body.approved === true;
      const remember = body.remember === true;
      touchHumanInput("web:approve");
      const channel = currentRun?.approvals;
      if (!channel) return json(res, 409, { error: "当前没有等待审批的运行" });
      const outcome = channel.settle(id, { approved, reason: approved ? "用户批准" : "用户拒绝" }, remember);
      if (!outcome.ok) return json(res, 409, { error: "该审批已失效（超时或重复点击）" });
      if (outcome.scope) broadcast({ type: "notice", level: "info", message: `已记住：${outcome.scope.label}` });
      return json(res, 200, { ok: true, scope: outcome.scope ?? null });
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 回答模型提的问题（ask_user）
  //
  // 两条路，看起来一样、后果不同：
  //   前台还在等 → 兑现 promise，答案进**这次工具调用的结果**；
  //   前台已超时（continued）→ 答案走 `agent.deliver()`，成为一条
  //   `source=user-question-reply` 的 user 消息，唤醒下一轮。
  //
  // 校验放在这里而不是通道里：迟到回答是外部输入，对不上号要说清，不能塞进历史。
  if (route === "/api/answer" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const callId = String(body.callId ?? body.id ?? "");
      touchHumanInput("web:answer");
      const run = currentRun ?? lastRun;
      if (!run?.questions) return json(res, 409, { error: "当前没有可回答的提问" });

      const active = questionStateOf(run.session).active.find((q) => q.callId === callId);
      if (!active) return json(res, 409, { error: `没有正在等回答的提问（callId=${callId || "空"}）` });

      const answers = readAnswers(body.answers);
      if (!answers) return json(res, 400, { error: "answers 应为 [{id, selected[], custom?}]" });
      const invalid = validateAnswers(active.questions, answers);
      if (invalid) return json(res, 400, { error: invalid });

      const settled = run.questions.settle(callId, answers);
      if (!settled.ok) return json(res, 409, { error: settled.reason });

      if (settled.mode === "late") {
        // 前台早就结束了：把答案作为一条 user 消息投回去（日志里 source 标明来源）
        const text = lateAnswerText(callId, active.questions, answers);
        broadcast({ type: "ask/answered", callId, channel: "web", late: true, answers: answers.length });
        void run.agent
          .deliver(text, "user-question-reply")
          .then((reason) => {
            if (reason) {
              run.emit("run/done", {
                reason: reason.kind,
                turns: run.agent.stats.turns,
                steps: run.agent.stats.steps,
              });
            }
          })
          .catch((err: unknown) => {
            run.emit("run/error", { message: err instanceof Error ? err.message : String(err) });
          });
        return json(res, 200, { ok: true, mode: "late" });
      }

      // 前台这条路：工具自己会 emit ask/answered（浏览器已经收到），这里不重复广播
      return json(res, 200, { ok: true, mode: "foreground" });
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 取消
  if (route === "/api/stop" && req.method === "POST") {
    touchHumanInput("web:stop");
    if (!currentRun) return json(res, 200, { ok: true, note: "当前没有运行" });
    currentRun.approvals?.denyAll("用户在 Web 界面点了停止");
    currentRun.questions?.cancelAll("用户在 Web 界面点了停止，没有回答这个问题");
    currentRun.controller.abort("用户在 Web 界面点了停止");
    clearQueuedTurns("用户停止了当前运行");
    broadcast({ type: "notice", level: "warn", message: "已请求取消当前运行" });
    return json(res, 200, { ok: true });
  }

  json(res, 404, { error: "not found" });
});

function collectAnchors(session: Session): Array<{ content: string; retracted: boolean }> {
  const retractedSeqs = new Set<number>();
  for (const e of session.log) {
    if (e.type === "anchor/retract") retractedSeqs.add(Number(e.data.seq));
  }
  const out: Array<{ content: string; retracted: boolean }> = [];
  for (const e of session.log) {
    if (e.type !== "anchor/message") continue;
    out.push({ content: String(e.data.content ?? ""), retracted: retractedSeqs.has(e.seq) });
  }
  return out;
}

function emptyMeter() {
  return {
    lastInput: 0,
    lastOutput: 0,
    totalInput: 0,
    totalOutput: 0,
    peakInput: 0,
    wCjk: 1,
    wOther: 0.278,
    samples: 0,
    envelopeHits: 0,
    cacheRead: 0,
    budget: loadConfig().contextBudget,
    pressure: 0,
  };
}

// 启动前连一次 MCP：失败只打印，不让整个服务起不来
const bootCfg = loadConfig();

if (bootCfg.lsp && Object.keys(bootCfg.lspServers).length > 0) {
  lspManager = createLspManager({ cwd: bootCfg.cwd, servers: bootCfg.lspServers, emit: (type, data) => broadcast({ type, ...data }) });
  for (const problem of lspManager.configuredProblems) {
    broadcast({ type: "notice", level: "warn", message: `LSP 跳过：${problem.name} —— ${problem.reason}` });
  }
}
// 浏览器（1.6）：和 CLI 同一条路径 —— 展开成 Playwright MCP 服务器配置。
const bootAttachmentsStore = bootAttachments(bootCfg.cwd);

// 长期员工 + 团队任务板：Host 级运行时，进程启动时按配置创建（跨 /api/run 存活）。
let taskStore: TaskStore | undefined;
let taskDispatcher: TaskDispatcher | undefined;
let triggerService: TriggerService | undefined;
if (bootCfg.staff.enabled) {
  const staffLlm = new DeepSeekLlm({
    baseUrl: bootCfg.baseUrl,
    apiKey: bootCfg.apiKey,
    idleTimeoutMs: bootCfg.llmIdleTimeoutMs,
    ...(bootAttachmentsStore ? { attachments: bootAttachmentsStore } : {}),
  });
  const staffMemoryDir = bootCfg.memoryDir ? path.resolve(bootCfg.cwd, bootCfg.memoryDir) : MEMORY_DIR;
  taskStore = new TaskStore({ emit: (type, data) => broadcast({ type, ...data }), defaultLeaseMs: bootCfg.staff.leaseMs });
  staffRuntime = new StaffRuntime({
    cfg: bootCfg,
    llm: staffLlm,
    emit: (type, data) => broadcast({ type, ...data }),
    memoryDir: staffMemoryDir,
    maxMembers: bootCfg.staff.maxMembers,
    reportMaxChars: bootCfg.staff.reportMaxChars,
    taskStore,
    deliverToLeader: (text, source) => wakeLeaderWith(text, source),
  });
  taskDispatcher = new TaskDispatcher({
    store: taskStore,
    workers: staffRuntime.workerPool(),
    emit: (type, data) => broadcast({ type, ...data }),
    notifyLeader: (text) => staffRuntime!.queueLeaderNotice(text),
    leaseMs: bootCfg.staff.leaseMs,
    stallMs: bootCfg.staff.stallMs,
    tickMs: bootCfg.staff.tickMs,
    log: (line) => console.log(line),
  });
  staffRuntime.setDispatcher(taskDispatcher);
  taskDispatcher.start();
  // 触发层（阶段 A）：文件投递箱 / webhook / 定时器 → 任务板 → 派发器
  if (bootCfg.triggers.enabled) {
    triggerService = new TriggerService({
      taskStore,
      kick: () => taskDispatcher?.kick(),
      emit: (type, data) => broadcast({ type, ...data }),
      maxEventsPerMinute: bootCfg.triggers.maxEventsPerMinute,
      pollMs: bootCfg.triggers.pollMs,
      timerTickMs: bootCfg.triggers.timerTickMs,
      log: (line) => console.log(line),
    });
    triggerService.start();
  }
  const staffCount = staffRuntime.list().length;
  const pendingTasks = taskStore.list({ status: ["pending", "working", "claimed"] }).length;
  broadcast({
    type: "notice",
    level: "info",
    message: `员工已启用：${staffCount} 人在册 · 任务板 ${pendingTasks} 个未结束（左侧可查看）`,
  });
  // 员工权限：与主 agent 相同的**能力**（全写、全工具），会话隔离。
  broadcast({
    type: "notice",
    level: "info",
    message: `员工权限：policy=${bootCfg.staff.policy} · 沙箱 ${bootCfg.sandboxMode}（与主会话同能力；仅会话隔离）`,
  });
  if (bootCfg.staff.policy === "ask") {
    broadcast({
      type: "notice",
      level: "warn",
      message: "staff.policy=ask：员工无人值守，会一直等不到批准（建议 allow / readonly）",
    });
  }
}

const browserExpanded = bootCfg.browserUse.enabled ? expandBrowserUse(bootCfg.browserUse, bootCfg.cwd) : undefined;
if (browserExpanded?.problem) {
  broadcast({ type: "notice", level: "warn", message: `浏览器配置有问题：${browserExpanded.problem}` });
}
const bootMcpServers = {
  ...(bootCfg.mcp ? bootCfg.mcpServers : {}),
  ...(browserExpanded && !browserExpanded.problem ? { [BROWSER_SERVER_NAME]: browserExpanded.server } : {}),
};
if (Object.keys(bootMcpServers).length > 0) {
  mcp = await attachMcpTools(bootMcpServers, {
    emit: (type, data) => broadcast({ type, ...data }),
    ...(bootAttachmentsStore ? { attachments: bootAttachmentsStore } : {}),
    ...(bootCfg.breakerThreshold > 0
      ? { breaker: { failureThreshold: bootCfg.breakerThreshold, cooldownMs: bootCfg.breakerCooldownMs } }
      : {}),
  });
  for (const s of mcp.servers) {
    broadcast({ type: "notice", level: "info", message: `MCP 已连：${s.name}（${s.tools.length} 个工具${s.protocolVersion ? ` · ${s.protocolVersion}` : ""}）` });
  }
  for (const f of mcp.failures) {
    broadcast({ type: "notice", level: "warn", message: `MCP 跳过：${f.name} —— ${f.reason}` });
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    triggerService?.stop();
    taskDispatcher?.stop();
    for (const client of mcp.clients) void client.close();
    void closeAllShellSessions();
    void closeAllJobRegistries();
    void closeAllLspManagers();
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => {
  console.log(`myprototype web → http://${HOST}:${PORT}`);
  console.log(`工作目录：${process.cwd()}`);
});
