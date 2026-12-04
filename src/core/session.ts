/**
 * 会话 = 只追加的事件日志 + surface（指针数组）+ 投影缓存，并支持 JSONL 落盘/恢复。
 *
 * 三层，一定分清：
 *   事件日志（真相）  events     只追加，永不修改，落盘到 sessions/<id>.jsonl
 *   surface（视图）   _nodes     指向日志 seq，决定谁参与投影
 *   投影（请求）      derived    由 surface 算出来的消息数组
 *
 * 压缩只改中间那层：日志长度不变，surface 变短，请求变短。
 */

import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "./paths.ts";
import type { Block, Message } from "../domain/index.ts";

// ═══════════════════════════ 事件 ═══════════════════════════

export type SurfaceOp =
  | { op: "append" }
  | { op: "replace"; startSeq: number; endSeq: number; sourceEventSeqs: number[] };

export interface SessionEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
  surfaceOp?: SurfaceOp;
}

const SURFACE_TYPES = new Set([
  "system/message",
  "user/message",
  "assistant/message",
  "tool/result",
  "developer/message",
  /** 约束锚点：一旦写入就受保护，压缩永远绕不过去 */
  "anchor/message",
]);

/** 只有这类事件天然受保护（system 头另有位置规则）。 */
const ANCHOR_TYPE = "anchor/message";

/**
 * 投影时**只保留最新的 system 消息**，并把它放到最前。
 *
 * 系统提示词段位化之后，提示词可能在中途更新（工具集/策略/cwd 变了）。
 * 历史里表现为"又追加了一条 system/message"，而请求里只该出现最新那份。
 * 这是"只改镜头、不删胶片"在系统提示词上的应用。
 */
function keepLatestSystem(messages: Message[]): Message[] {
  let lastSystem = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "system") {
      lastSystem = i;
      break;
    }
  }
  if (lastSystem === -1) return [...messages];
  const rest = messages.filter((m) => m.role !== "system");
  return [messages[lastSystem], ...rest];
}

/** 中断修复写入的合成结果正文；projection 的兜底也用它（标记必须一致，见 question-state）。 */
const INTERRUPTED_RESULT_TEXT =
  "上一次运行中断，该工具调用没有产生结果（TOOL_OUTCOME_UNKNOWN）。如仍需要该信息，请重新调用。";

type ToolResultBlock = Extract<Block, { type: "tool-result" }>;

/** 这条 tool_result 是不是"没有真实结果"的合成兜底（中断修复写的那条）。 */
function isSyntheticToolResult(block: ToolResultBlock): boolean {
  return block.content.includes("TOOL_OUTCOME_UNKNOWN");
}

/**
 * 投影层的形状兜底 ①：一次 tool_use 只能配一条 tool_result。
 *
 * 为什么必须有：日志里可能出现同一 callId 的多条结果 —— 典型是两个进程同时碰
 * 一条会话时，"中断补写"的合成结果和真实结果都落了盘。原样投影出去，真实 API
 * 会直接 400：`each tool_use must have a single result. Found multiple tool_result blocks`。
 *
 * 去重规则：优先保留真实结果（不带的 TOOL_OUTCOME_UNKNOWN 标记的那条）；
 * 同类则保留靠后的那条（越晚落盘越接近最终事实）。
 */
function dedupeToolResults(messages: Message[]): Message[] {
  const winner = new Map<string, { message: number; block: number; content: ToolResultBlock }>();
  for (let mi = 0; mi < messages.length; mi++) {
    const message = messages[mi];
    if (message.role !== "tool") continue;
    for (let bi = 0; bi < message.content.length; bi++) {
      const block = message.content[bi];
      if (block.type !== "tool-result") continue;
      const prev = winner.get(block.toolCallId);
      const prevSynthetic = prev !== undefined && isSyntheticToolResult(prev.content);
      const synthetic = isSyntheticToolResult(block);
      if (prev === undefined || prevSynthetic || !synthetic) {
        winner.set(block.toolCallId, { message: mi, block: bi, content: block });
      }
    }
  }

  const out: Message[] = [];
  for (let mi = 0; mi < messages.length; mi++) {
    const message = messages[mi];
    if (message.role !== "tool") {
      out.push(message);
      continue;
    }
    const kept = message.content.filter((block, bi) => {
      if (block.type !== "tool-result") return true;
      const w = winner.get(block.toolCallId);
      return w !== undefined && w.message === mi && w.block === bi;
    });
    if (kept.length === 0) continue;
    out.push(kept.length === message.content.length ? message : { ...message, content: kept });
  }
  return out;
}

/**
 * 投影层的形状兜底 ②：把 tool_result **重新排到对应 tool_use 的后面**。
 *
 * 真实 API 的硬约束是：assistant 消息里的 tool_use，其 tool_result 必须出现在
 * **紧接着的** user 消息里。但日志里可能出现"中间插了一条别的消息"的历史 ——
 * 2026-12-03 22:07 的真实事故：后台任务完成通知（user/message source=job）在
 * 工具执行期间被另一个闲置 agent 写进了同一条会话，正好插在 tool_use 和它的
 * tool_result 之间。
 *
 * 旧实现（只在紧邻位置找结果）遇到这种历史会误判成"缺结果"并补一条合成结果，
 * 于是同一个 callId 有了两条 tool_result → 真实 API 依然 400。现在改成：
 *   1. 先把所有 tool_result 收起来（dedupe 之后每个 callId 只剩一条）；
 *   2. 遍历消息，遇到带 tool_use 的 assistant 就把对应结果**紧跟其后**插回去；
 *   3. 找不到结果的 tool_use 补一条 TOOL_OUTCOME_UNKNOWN（投影补，不写日志）；
 *   4. 找不到 tool_use 的结果直接丢弃（API 不接受"没有调用方的 tool_result"）。
 *
 * 这一步只改"视图"，日志一个字节不动 —— 读路径保持无副作用。
 */
export function pairToolResults(messages: Message[]): Message[] {
  const results = new Map<string, Extract<Block, { type: "tool-result" }>>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const block of message.content) {
      if (block.type === "tool-result" && !results.has(block.toolCallId)) results.set(block.toolCallId, block);
    }
  }

  const out: Message[] = [];
  for (const message of messages) {
    if (message.role === "tool") continue; // 结果统一在 assistant 后面重新插入
    out.push(message);
    if (message.role !== "assistant") continue;
    const calls = message.content.filter((b): b is Extract<Block, { type: "tool-call" }> => b.type === "tool-call");
    if (calls.length === 0) continue;
    for (const call of calls) {
      const result = results.get(call.id);
      out.push({
        role: "tool",
        content: result
          ? [result]
          : [{ type: "tool-result", toolCallId: call.id, content: INTERRUPTED_RESULT_TEXT, isError: true }],
      });
    }
  }
  return out;
}

export interface SessionMeta {
  id: string;
  model: string;
  cwd: string;
  createdAt: string;
}

export interface AppendResult {
  event: SessionEvent;
  shadowed: number[];
}

// ═══════════════════════════ 会话 ═══════════════════════════

export class Session {
  readonly id: string;
  readonly meta: SessionMeta;
  private readonly events: SessionEvent[] = [];
  private _nodes: number[] = [];
  private replaceGeneration = 0;
  private contentGeneration = 0;
  private derived: Message[] = [];
  private derivedNodes = 0;
  private derivedGeneration = 0;
  private readonly filePath?: string;
  /** 本进程最后一次落盘后的文件字节数：写入前用它发现"另一个进程也写过这条会话"。 */
  private persistedBytes = 0;
  /** 已被撤回的锚点 seq。由 anchor/retract 事件驱动，随日志重放恢复。 */
  private readonly retracted = new Set<number>();

  onAppend?: (e: SessionEvent, shadowed: number[]) => void;

  private constructor(meta: SessionMeta, filePath?: string) {
    this.meta = meta;
    this.id = meta.id;
    this.filePath = filePath;
  }

  // ─────────────────────── 创建 / 恢复 ───────────────────────

  static create(
    meta: { model: string; cwd: string; id?: string; parent?: string; depth?: number },
    persist = true,
  ): Session {
    const id = meta.id ?? `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const full: SessionMeta = {
      id,
      model: meta.model,
      cwd: meta.cwd,
      createdAt: new Date().toISOString(),
      ...(meta.parent ? { parent: meta.parent } : {}),
      ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
    };
    const s = new Session(full, persist ? path.join(SESSIONS_DIR, `${id}.jsonl`) : undefined);
    s.append("session/created", { meta: full });
    return s;
  }

  /**
   * 从父会话的日志前缀派生一个子会话（对应 DSH 的 subagent_fork）。
   *
   * 只取 [0, untilSeq)：也就是**已完成的轮次**，不含父级当前进行中的那一轮。
   * 这就是工具描述里那句 "it does not see the current in-flight turn" 的代码形态。
   */
  static forkFrom(meta: SessionMeta, events: readonly SessionEvent[], persist = false): Session {
    const s = new Session(meta, persist ? path.join(SESSIONS_DIR, `${meta.id}.jsonl`) : undefined);
    for (const e of events) s.loadEvent(e);
    return s;
  }

  /**
   * 只读加载：**绝不写日志**。
   *
   * 这一点是安全边界，不是风格问题：Web 页面刷新（/api/sessions/history）也会走这里。
   * 如果加载时顺手"修复中断"，那么另一个进程正在跑的会话在该进程看来永远是"中断"的
   * （assistant 已落盘、工具还没返回），读方就会补写一条合成结果，把正常日志写坏
   * （重复 seq、重复 tool_result，真实事故见 2026-12-03 的会话）。
   *
   * 需要补写的地方只有一个语义点："本进程即将继续写这条会话"
   * （CLI --resume / Web 起新的一轮），见 repairInterruptedTail 的调用点。
   */
  static load(id: string): Session {
    const file = path.join(SESSIONS_DIR, `${id}.jsonl`);
    if (!fs.existsSync(file)) throw new Error(`会话不存在：${id}`);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
    if (lines.length === 0) throw new Error(`会话为空：${id}`);
    const first = JSON.parse(lines[0]) as SessionEvent;
    const meta = first.data.meta as SessionMeta;
    const s = new Session(meta, file);
    for (const line of lines) {
      const e = JSON.parse(line) as SessionEvent;
      s.loadEvent(e);
    }
    s.persistedBytes = fs.statSync(file).size;
    return s;
  }

  /**
   * 修复中断的尾部（**只在即将继续写这条会话时调用**，别在加载里调）。
   *
   * 上一次运行如果停在 assistant(tool_use) 之后、结果写入之前，尾部就会缺 tool/result，
   * 下一次请求会因"tool_use 没有配对结果"直接 400。
   * 这里补一条合成结果（对应 DSH 的 TOOL_OUTCOME_UNKNOWN）。
   *
   * 只在"最后一条 assistant 之后没有任何其他可见消息"时才动手，
   * 避免把正常历史改坏。
   */
  repairInterruptedTail(): number {
    let lastAsst = -1;
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i].type === "assistant/message") {
        lastAsst = i;
        break;
      }
    }
    if (lastAsst === -1) return 0;

    const msg = this.events[lastAsst].data.message as Message | undefined;
    const calls = (msg?.content ?? []).filter(
      (b): b is Extract<Block, { type: "tool-call" }> => b.type === "tool-call",
    );
    if (calls.length === 0) return 0;

    const have = new Set<string>();
    for (let i = lastAsst + 1; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.type === "tool/result") have.add(String(e.data.callId));
      else if (SURFACE_TYPES.has(e.type)) return 0; // 后面还有别的可见消息 → 不是中断
    }

    let repaired = 0;
    for (const call of calls) {
      if (have.has(call.id)) continue;
      this.append(
        "tool/result",
        {
          callId: call.id,
          name: call.name,
          content: INTERRUPTED_RESULT_TEXT,
          isError: true,
        },
        { op: "append" },
      );
      repaired++;
    }
    return repaired;
  }

  static list(): Array<{
    id: string;
    model: string;
    updatedAt: string;
    events: number;
    preview: string;
    /** 子代理会话带 parent/depth；顶层会话没有这两个字段。CLI `--list --all` 靠它们分组。 */
    parent?: string;
    depth?: number;
  }> {
    if (!fs.existsSync(SESSIONS_DIR)) return [];
    return fs
      .readdirSync(SESSIONS_DIR)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => {
        const full = path.join(SESSIONS_DIR, f);
        try {
          const lines = fs.readFileSync(full, "utf8").split("\n").filter((l) => l.trim());
          const meta = (JSON.parse(lines[0]) as SessionEvent).data.meta as SessionMeta;
          let preview = "";
          for (const line of lines) {
            const e = JSON.parse(line) as SessionEvent;
            if (e.type === "user/message") {
              const m = e.data.message as Message;
              preview = m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join(" ");
              break;
            }
          }
          return {
            id: meta.id,
            model: meta.model,
            updatedAt: new Date(fs.statSync(full).mtimeMs).toISOString(),
            events: lines.length,
            preview: preview.slice(0, 60),
            ...(meta.parent ? { parent: meta.parent } : {}),
            ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
          };
        } catch {
          return undefined;
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ─────────────────────── 读 ───────────────────────

  get logLength(): number {
    return this.events.length;
  }
  get nodeCount(): number {
    return this._nodes.length;
  }
  get nodes(): readonly number[] {
    return this._nodes;
  }
  get log(): readonly SessionEvent[] {
    return this.events;
  }
  get persisted(): boolean {
    return this.filePath !== undefined;
  }

  // ─────────────────────── 受保护节点（约束锚点） ───────────────────────

  /**
   * 某条事件是否受保护。
   *
   * 关键是：**保护状态不是独立状态，而是由事件类型推导出来的**。
   * 所以它天然跟着日志落盘、跟着重放恢复 —— 不需要额外的一致性维护。
   *
   * 受保护的有两类：
   *  1. 人工/模型固化的约束锚点（anchor/message）
   *  2. surface 的第 0 号节点（系统提示词），按位置判断
   */
  isProtected(seq: number): boolean {
    const e = this.events[seq];
    if (!e) return false;
    if (e.type === ANCHOR_TYPE) return !this.retracted.has(seq);
    return this._nodes[0] === seq;
  }

  /** 当前 surface 上所有仍然生效的锚点。 */
  activeAnchors(): Array<{ seq: number; content: string; reason?: string; createdAt?: string }> {
    return this._nodes
      .filter((s) => this.events[s]?.type === ANCHOR_TYPE && !this.retracted.has(s))
      .map((s) => ({
        seq: s,
        content: String(this.events[s].data.content ?? ""),
        reason: this.events[s].data.reason ? String(this.events[s].data.reason) : undefined,
        createdAt: this.events[s].data.createdAt ? String(this.events[s].data.createdAt) : undefined,
      }));
  }

  /**
   * 撤回一条锚点。
   *
   * 不删除、不替换，只追加一条 anchor/retract 事件 —— 日志依然只追加，
   * 撤回动作本身永久留痕，重放也能复现"曾经有过这条约束，某时被撤回"。
   */
  retractAnchor(seq: number, opts: { reason: string; by: "user" | "model" }): AppendResult {
    const e = this.events[seq];
    if (!e) throw new Error(`撤回失败：不存在 seq=${seq}`);
    if (e.type !== ANCHOR_TYPE) throw new Error(`撤回失败：seq=${seq} 不是锚点（类型 ${e.type}），锚点机制不能用于其他节点`);
    if (this.retracted.has(seq)) throw new Error(`撤回失败：seq=${seq} 已经被撤回过了`);
    return this.append("anchor/retract", { seq, reason: opts.reason, by: opts.by, at: new Date().toISOString() });
  }

  /** 当前 surface 上所有受保护节点（按 surface 顺序）。 */
  get protectedSeqs(): number[] {
    return this._nodes.filter((s) => this.isProtected(s));
  }

  // ─────────────────────── 写（唯一入口） ───────────────────────

  append(type: string, data: Record<string, unknown>, surfaceOp?: SurfaceOp): AppendResult {
    // 空 type 曾经被悄悄写进日志过（`session.append()` 少传参数 → JSON 里只剩 {"seq":1}）。
    // 这种事件既不能投影也不能解释，落盘之后就是永久垃圾 —— 在入口挡住（日志只追加，写错擦不掉）。
    if (typeof type !== "string" || type.length === 0) {
      throw new Error(`Session.append：type 不能为空（日志只追加，写错擦不掉）`);
    }
    this.assertSingleWriter();
    const event: SessionEvent = { seq: this.events.length, type, data };
    let shadowed: number[] = [];

    if (surfaceOp?.op === "append") {
      if (!SURFACE_TYPES.has(type)) throw new Error(`事件 "${type}" 不能进 surface`);
      event.surfaceOp = surfaceOp;
    } else if (surfaceOp?.op === "replace") {
      if (!SURFACE_TYPES.has(type)) throw new Error(`替换事件 "${type}" 不能进 surface`);
      const { startSeq, endSeq } = surfaceOp;
      const startIdx = this._nodes.indexOf(startSeq);
      const endIdx = this._nodes.indexOf(endSeq);
      if (startIdx === -1) throw new Error(`replace: startSeq ${startSeq} 不在 surface 上`);
      if (endIdx === -1) throw new Error(`replace: endSeq ${endSeq} 不在 surface 上`);
      if (startIdx > endIdx) throw new Error("replace: startSeq 在 endSeq 之后");

      shadowed = this._nodes.slice(startIdx, endIdx + 1);
      const missing = shadowed.filter((s) => !surfaceOp.sourceEventSeqs.includes(s));
      if (missing.length > 0) {
        throw new Error(`replace: sourceEventSeqs 必须覆盖全部被遮蔽节点，缺少 ${missing.join(",")}`);
      }
      // 第 0 号节点 = 系统提示词，受保护
      if (startIdx === 0) {
        const allowed = this._nodes.length === 1 && type === "system/message" && shadowed.length === 1;
        if (!allowed) throw new Error("replace: 第 0 号节点是系统提示词，只能用 system/message 精确替换单个节点");
      }
      // 约束锚点受保护：任何替换都不能遮蔽（压缩会自动绕开，这里是最后一道防线）
      const blocked = shadowed.filter((s) => this.isProtected(s) && s !== this._nodes[0]);
      if (blocked.length > 0) {
        throw new Error(`replace: 不能遮蔽受保护的约束锚点 seq=${blocked.join(",")}`);
      }
      // tool/result 的替换只允许改 content —— 不能借替换之名伪造调用身份
      if (type === "tool/result") {
        if (shadowed.length !== 1) {
          throw new Error("tool/result 的替换必须精确指向当前 surface 上的一个节点");
        }
        const target = this.events[shadowed[0]];
        if (target.type !== "tool/result") {
          throw new Error("tool/result 的替换目标必须也是一条 tool/result");
        }
        if (target.data.callId !== data.callId) {
          throw new Error("tool/result 替换不得改变 callId");
        }
        if (Boolean(target.data.isError) !== Boolean(data.isError)) {
          throw new Error("tool/result 替换不得改变 isError");
        }
      }
      event.surfaceOp = surfaceOp;
    }

    this.events.push(event);
    this.applySurface(event);
    this.trackState(event);
    this.persistEvent(event);
    this.onAppend?.(event, shadowed);
    return { event, shadowed };
  }

  /** 由事件驱动的派生状态（目前只有锚点撤回）。append 与 load 共用，保证重放一致。 */
  private trackState(event: SessionEvent): void {
    if (event.type === "anchor/retract") {
      const target = Number(event.data.seq);
      if (Number.isFinite(target)) this.retracted.add(target);
    }
  }

  private applySurface(event: SessionEvent): void {
    if (event.surfaceOp?.op === "append") {
      this._nodes.push(event.seq);
    } else if (event.surfaceOp?.op === "replace") {
      const startIdx = this._nodes.indexOf(event.surfaceOp.startSeq);
      const endIdx = this._nodes.indexOf(event.surfaceOp.endSeq);
      this._nodes.splice(startIdx, endIdx - startIdx + 1, event.seq);
      this.replaceGeneration++;
      this.contentGeneration++;
    }
  }

  /** 恢复用：只回放，不校验也不落盘。 */
  private loadEvent(event: SessionEvent): void {
    this.events.push(event);
    this.applySurface(event);
    this.trackState(event);
  }

  /**
   * 写入前的单写者检查。
   *
   * 日志只追加，seq 由本进程内存里的长度决定。如果另一个进程也往同一个文件写过，
   * 本进程再写就会写出重复 seq —— 之后所有"按 seq 取事件"的投影都会错位，
   * 真实 API 还会因为重复 tool_result 直接 400（2026-12-03 的真实事故）。
   *
   * 代价只是一次 stat：宁可在这里报错停下，也不要产出一份坏日志。
   */
  private assertSingleWriter(): void {
    if (!this.filePath) return;
    let size: number;
    try {
      size = fs.statSync(this.filePath).size;
    } catch {
      return; // 文件还不存在：本进程是第一个写的人
    }
    if (size === this.persistedBytes) return;
    throw new Error(
      `会话 ${this.id} 的日志被另一个进程写过了（磁盘 ${size} 字节，本进程预期 ${this.persistedBytes} 字节）。` +
        "为避免写坏日志，本次写入已拒绝。请只保留一个进程操作这条会话，重启当前进程后再继续。",
    );
  }

  private persistEvent(event: SessionEvent): void {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const line = JSON.stringify(event) + "\n";
      fs.appendFileSync(this.filePath, line, "utf8");
      this.persistedBytes += Buffer.byteLength(line, "utf8");
    } catch {
      // 落盘失败不影响主流程，但会在 trace 里被 notice 显示
    }
  }

  // ─────────────────────── 约束锚点 ───────────────────────

  /**
   * 固化一条约束锚点。
   *
   * 它一旦写入，就永远留在 surface 上：压缩会绕开它，replace 也会拒绝遮蔽它。
   * 这是"重要的东西不进入摘要"的实现方式 —— 不靠更好的摘要，靠更硬的锚点。
   */
  anchor(content: string, reason?: string): AppendResult {
    return this.append(
      ANCHOR_TYPE,
      { content, ...(reason ? { reason } : {}), createdAt: new Date().toISOString() },
      { op: "append" },
    );
  }

  /**
   * 待落地的锚点队列。
   *
   * 为什么需要队列：工具在**批次执行中**直接往 surface 追加节点，
   * 会把节点插到 assistant(tool_use) 和 tool/result 之间，破坏"tool_result 必须紧邻 tool_use"。
   * DSH 的处理是把工具产生的上下文 splice 到 next-step inbox，等本步结束再准入。
   * 这里用同样的思路：工具只登记，loop 在写完所有 tool/result 之后再 flush。
   */
  private readonly pendingAnchors: Array<{ content: string; reason?: string }> = [];

  queueAnchor(content: string, reason?: string): void {
    this.pendingAnchors.push({ content, ...(reason ? { reason } : {}) });
  }

  /** 由 loop 在工具结果全部落盘之后调用。返回实际固化的条数。 */
  flushAnchors(): number {
    const queued = this.pendingAnchors.splice(0, this.pendingAnchors.length);
    let n = 0;
    for (const item of queued) {
      const dup = this.activeAnchors().find((a) => a.content.trim() === item.content.trim());
      if (dup) continue;
      this.anchor(item.content, item.reason);
      n++;
    }
    return n;
  }

  // ─────────────────────── 投影 ───────────────────────

  deriveMessages(): Message[] {
    const generation = this.contentGeneration;
    if (generation !== this.derivedGeneration) {
      this.derived = [];
      this.derivedNodes = 0;
      this.derivedGeneration = generation;
    }
    for (const seq of this._nodes.slice(this.derivedNodes)) {
      const msg = this.deriveEventMessage(this.events[seq]);
      if (msg) this.derived.push(msg);
    }
    this.derivedNodes = this._nodes.length;
    // 系统提示词更新在历史里是"再追加一条"（0.5）；视图只该看**最新那份**。
    // 旧快照留在日志里可审计，但绝不能同时进请求 —— 模型会看到互相矛盾的版本。
    //
    // 最后两道是**请求形状**的兜底（日志坏了也不能让 API 400）：
    //   ① 同一个 callId 的多条 tool_result → 只留一条；
    //   ② tool_result 重新排到 tool_use 后面；缺的补 TOOL_OUTCOME_UNKNOWN（不写日志）。
    return pairToolResults(dedupeToolResults(keepLatestSystem(this.derived)));
  }

  deriveEventMessage(event: SessionEvent): Message | null {
    switch (event.type) {
      case "anchor/message": {
        // 已撤回的锚点不再进模型视野（节点仍在 surface 上占位，但投影为 null）
        if (this.retracted.has(event.seq)) return null;
        // 锚点在投影里就是一条醒目的 user 消息，永远排在被压缩区之外
        const content = String(event.data.content ?? "");
        const reason = event.data.reason ? `\n（为什么重要：${String(event.data.reason)}）` : "";
        return {
          role: "user",
          content: [{ type: "text", text: `【不可遗忘的约束 seq=${event.seq}】\n${content}${reason}` }],
        };
      }
      case "system/message":
      case "user/message":
      case "assistant/message":
      case "developer/message": {
        const message = event.data.message as Message | undefined;
        if (!message) return null;
        if (message.content.length === 0) return null;
        if (event.type === "developer/message") return { role: "user", content: message.content };
        return message;
      }
      case "tool/result": {
        const images = readImageMetas(event.data.images);
        const block: Block = {
          type: "tool-result",
          toolCallId: event.data.callId as string,
          content: event.data.content as string,
          ...(event.data.isError === true ? { isError: true } : {}),
          ...(images.length > 0 ? { images } : {}),
        };
        return { role: "tool", content: [block] };
      }
      default:
        return null;
    }
  }

  // ─────────────────────── 观测 ───────────────────────

  stats(): {
    logLength: number;
    nodeCount: number;
    derivedCount: number;
    replaceGeneration: number;
    shadowedEvents: number;
    protectedNodes: number;
  } {
    const live = new Set(this._nodes);
    const everNodes = this.events.filter((e) => SURFACE_TYPES.has(e.type)).length;
    return {
      logLength: this.events.length,
      nodeCount: this._nodes.length,
      derivedCount: this.deriveMessages().length,
      replaceGeneration: this.replaceGeneration,
      shadowedEvents: everNodes - live.size,
      protectedNodes: this.protectedSeqs.length,
    };
  }

  describeSurface(): string[] {
    return this._nodes.map((seq, i) => {
      const e = this.events[seq];
      const lock = this.isProtected(seq) ? "🔒 " : "   ";
      return `  ${lock}[${String(i).padStart(2)}] seq=${String(seq).padStart(4)}  ${e.type.padEnd(18)} ${previewOf(this.deriveEventMessage(e))}`;
    });
  }

  static replay(events: readonly SessionEvent[]): Session {
    const first = events[0];
    const meta = (first.data.meta as SessionMeta | undefined) ?? {
      id: "replay",
      model: "?",
      cwd: "?",
      createdAt: new Date().toISOString(),
    };
    const s = new Session(meta);
    for (const e of events) s.loadEvent(e);
    return s;
  }
}

function previewOf(m: Message | null): string {
  if (!m) return "(不投影)";
  const parts = m.content.map((b) => {
    switch (b.type) {
      case "text":
        return b.text.replace(/\n/g, " ").slice(0, 46);
      case "tool-call":
        return `call:${b.name}`;
      case "tool-result":
        return `result:${b.content.replace(/\n/g, " ").slice(0, 30)}`;
      case "image":
        return `image:${b.image.mediaType} ${b.image.width}x${b.image.height}`;
    }
  });
  return `${m.role} · ${parts.join(" | ")}`;
}

/**
 * 从事件数据里读图片元数据（日志是外部可改的，形状要校验）。
 * 只接受完整元数据；坏条目**丢弃**（不让一条坏日志把整个投影搞崩）。
 */
export function readImageMetas(value: unknown): ImageMeta[] {
  if (!Array.isArray(value)) return [];
  const out: ImageMeta[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || record.id.length < 8) continue;
    const mediaType = record.mediaType;
    if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/gif" && mediaType !== "image/webp") continue;
    if (typeof record.bytes !== "number" || record.bytes <= 0) continue;
    out.push({
      id: record.id,
      mediaType,
      bytes: record.bytes,
      width: typeof record.width === "number" ? record.width : 0,
      height: typeof record.height === "number" ? record.height : 0,
      ...(typeof record.source === "string" ? { source: record.source } : {}),
    });
  }
  return out;
}
