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
import crypto from "node:crypto";
import path from "node:path";
import { SESSIONS_DIR } from "./paths.ts";
import type { Block, Message } from "../domain/index.ts";
import { foldQuestions } from "./question-state.ts";
import { BLOB_THRESHOLD_CHARS, readBlob, saveBlob } from "./blob-store.ts";
import {
  DEFAULT_SEGMENT_MAX_BYTES,
  DEFAULT_SEGMENT_MAX_EVENTS,
  fileSha256,
  isSealedSegmentName,
  readEventLines,
  readEventLinesStrict,
  readManifest,
  segmentFileName,
  sealActiveFile,
  sessionActivePath,
  sessionLedgerPath,
  sessionLogPaths,
  sessionManifestPath,
  writeManifest,
  archiveSealedSegments,
  type CompactionLedgerRecord,
  type SegmentInfo,
  type SegmentManifest,
} from "./session-storage.ts";

// ═══════════════════════════ 事件 ═══════════════════════════

export type SurfaceOp =
  | { op: "append" }
  | { op: "replace"; startSeq: number; endSeq: number; sourceEventSeqs: number[] };

export interface SessionEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
  /** 事件发生时间（真源必须带；旧日志加载时会在内存里补近似值） */
  at?: string;
  /** 全局稳定事件身份：<sessionId>:<segmentId>:<seq> */
  eventId?: string;
  /** 所属日志段（从 1 开始） */
  segmentId?: number;
  /** 事件自校验（新写入事件才有；旧迁移事件没有） */
  checksum?: string;
  surfaceOp?: SurfaceOp;
}

/** 事件自校验：保持字段顺序稳定；加载时发现"合法 JSON 但内容被改"的位翻转。 */
function sessionEventChecksum(event: SessionEvent): string {
  const { checksum: _checksum, ...rest } = event;
  return crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 24);
}

export interface SessionOptions {
  /** 测试/特殊场景可注入时钟 */
  clock?: () => Date;
  /** 单段最大事件数（默认 5000） */
  segmentMaxEvents?: number;
  /** 单段最大字节（默认 64MiB） */
  segmentMaxBytes?: number;
}

const SURFACE_TYPES = new Set([
  "system/message",
  "user/message",
  "assistant/message",
  "tool/result",
  "developer/message",
  /** 约束锚点：一旦写入就受保护，压缩永远绕不过去 */
  "anchor/message",
  /** 跨段交接：封段时写进新段的第一条可见消息，投影从新段开始也不丢摘要/锚点/任务 */
  "segment/handoff",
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
  /** 章节化（Continue-As-New 等价物）：本章从哪条会话续出来 */
  chapterOf?: string;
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
  /** 当前活动段的字节数（封段阈值用） */
  private activeBytes = 0;
  /** 当前活动段 id（从 1 开始） */
  private _segmentId = 1;
  /** 当前活动段起始 seq */
  private _segmentStartSeq = 0;
  /** 已封存段（升序） */
  private sealed: SegmentInfo[] = [];
  /** 正在封段/写交接，防止递归 */
  private rotating = false;
  private readonly clock: () => Date;
  private readonly segmentMaxEvents: number;
  private readonly segmentMaxBytes: number;
  /** 压缩台账缓存（读日志派生；写文件在 recordCompaction） */
  private ledgerCache?: CompactionLedgerRecord[];
  /** 已被撤回的锚点 seq。由 anchor/retract 事件驱动，随日志重放恢复。 */
  private readonly retracted = new Set<number>();

  onAppend?: (e: SessionEvent, shadowed: number[]) => void;

  private constructor(
    meta: SessionMeta,
    filePath?: string,
    options: SessionOptions = {},
    sealed: SegmentInfo[] = [],
  ) {
    this.meta = meta;
    this.id = meta.id;
    this.filePath = filePath;
    this.clock = options.clock ?? (() => new Date());
    this.segmentMaxEvents = Math.max(2, options.segmentMaxEvents ?? DEFAULT_SEGMENT_MAX_EVENTS);
    this.segmentMaxBytes = Math.max(1024, options.segmentMaxBytes ?? DEFAULT_SEGMENT_MAX_BYTES);
    this.sealed = [...sealed];
    this._segmentId = (this.sealed.at(-1)?.segmentId ?? 0) + 1;
  }

  // ─────────────────────── 创建 / 恢复 ───────────────────────

  static create(
    meta: { model: string; cwd: string; id?: string; parent?: string; depth?: number },
    persist = true,
    options: SessionOptions = {},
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
    const s = new Session(full, persist ? sessionActivePath(id) : undefined, options);
    s.append("session/created", { meta: full });
    return s;
  }

  /**
   * 从父会话的日志前缀派生一个子会话（对应 DSH 的 subagent_fork）。
   *
   * 只取 [0, untilSeq)：也就是**已完成的轮次**，不含父级当前进行中的那一轮。
   * 这就是工具描述里那句 "it does not see the current in-flight turn" 的代码形态。
   */
  static forkFrom(
    meta: SessionMeta,
    events: readonly SessionEvent[],
    persist = false,
    options: SessionOptions = {},
  ): Session {
    if (!persist) {
      const s = new Session(meta, undefined, options);
      for (const e of events) {
        s.loadEvent({
          ...e,
          segmentId: 1,
          eventId: `${meta.id}:1:${e.seq}`,
          at: e.at ?? s.clock().toISOString(),
        });
      }
      return s;
    }

    // 持久化 fork：不能只把父前缀放内存——否则子文件从父 seq 开始写、没有
    // session/created，Session.load/listSessions 都读不到（真实残留文件问题）。
    // 这里把父前缀复制成一份完整子日志：seq 保持不变，首条 meta 换成子 meta，
    // eventId/checksum 重算；父前缀的 replace 引用 seq 不变，仍有效。
    if (events[0]?.type !== "session/created") {
      throw new Error("forkFrom(persist=true) 要求父前缀以 session/created 开始");
    }
    const lines: string[] = [];
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      const data = i === 0 ? { ...e.data, meta } : e.data;
      const copy: SessionEvent = {
        ...e,
        seq: i,
        segmentId: 1,
        eventId: `${meta.id}:1:${i}`,
        at: e.at ?? new Date().toISOString(),
        data,
      };
      delete copy.checksum;
      copy.checksum = sessionEventChecksum(copy);
      lines.push(JSON.stringify(copy));
    }
    const file = sessionActivePath(meta.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, lines.join("\n") + "\n", "utf8");
    fs.renameSync(tmp, file);
    return Session.load(meta.id, options);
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
  static load(id: string, options: SessionOptions = {}): Session {
    const manifestFile = sessionManifestPath(id);
    const manifestExists = fs.existsSync(manifestFile);
    const manifest = readManifest(id);
    if (manifestExists && !manifest) {
      throw new Error(`会话 ${id} 的段清单损坏（${path.basename(manifestFile)}），拒绝加载以免静默丢历史。`);
    }
    const sealed = [...(manifest?.segments ?? [])];
    const pending = manifest?.pending;
    if (pending && fs.existsSync(path.join(SESSIONS_DIR, pending.file))) {
      // 封段进行中崩溃：rename 已成功但 final manifest 没写；把 pending 当作已封存段加载。
      if (!sealed.some((s) => s.segmentId === pending.segmentId)) sealed.push(pending);
      sealed.sort((a, b) => a.segmentId - b.segmentId);
    }

    // 清单一致性：segmentId/seq 必须连续、无重复；缺段/孤儿段都必须明确报错。
    for (let i = 0; i < sealed.length; i++) {
      const seg = sealed[i]!;
      if (i === 0 && seg.startSeq !== 0) {
        throw new Error(`会话 ${id} 段清单不连续：第 1 段应从 seq 0 开始，实际 ${seg.startSeq}`);
      }
      if (i > 0) {
        const prev = sealed[i - 1]!;
        if (seg.segmentId !== prev.segmentId + 1) {
          throw new Error(`会话 ${id} 段清单损坏：segmentId ${prev.segmentId} 后出现 ${seg.segmentId}`);
        }
        if (seg.startSeq !== prev.endSeq + 1) {
          throw new Error(
            `会话 ${id} 段清单不连续：第 ${seg.segmentId} 段应从 seq ${prev.endSeq + 1} 开始，实际 ${seg.startSeq}`,
          );
        }
      }
      const file = path.join(SESSIONS_DIR, seg.archiveFile ?? seg.file);
      if (!fs.existsSync(file)) {
        throw new Error(
          `会话 ${id} 的第 ${seg.segmentId} 段缺失（期望 ${seg.file}${seg.archiveFile ? ` / ${seg.archiveFile}` : ""}）。` +
            "请从备份恢复，或确认是否误删了封存段；不允许静默跳过。",
        );
      }
    }
    if (manifest) {
      // 目录里有 manifest 未登记的封存段 → 说明清单与磁盘不一致，不能装作没看见
      const known = new Set([...sealed.map((s) => s.file), ...(manifest.pending ? [manifest.pending.file] : [])]);
      for (const name of fs.readdirSync(SESSIONS_DIR)) {
        if (name.startsWith(`${id}.seg-`) && isSealedSegmentName(name) && !known.has(name)) {
          throw new Error(`会话 ${id} 存在未登记的封存段 ${name}（manifest 与磁盘不一致）。`);
        }
      }
    }

    const active = sessionActivePath(id);
    const files = sealed
      .map((s) => path.join(SESSIONS_DIR, s.archiveFile ?? s.file))
      .concat(fs.existsSync(active) ? [active] : []);
    if (files.length === 0) throw new Error(`会话不存在：${id}`);

    // 先校验封存段 sha256，再解析任何一行：坏块必须在“读 meta/投影”之前被抓住。
    for (const seg of sealed) {
      if (!seg.sha256) continue;
      const actual = fileSha256(path.join(SESSIONS_DIR, seg.archiveFile ?? seg.file));
      if (actual !== seg.sha256) {
        throw new Error(
          `会话 ${id} 的第 ${seg.segmentId} 段校验失败（sha256 ${actual.slice(0, 12)}… != ${seg.sha256.slice(0, 12)}…）。` +
            "该段可能已损坏；请从备份恢复这一本书，其他段不要连带重写。",
        );
      }
    }

    const firstLines = readEventLinesStrict(files[0]!);
    if (firstLines.length === 0) throw new Error(`会话为空：${id}`);
    const meta = firstLines[0]!.data.meta as SessionMeta | undefined;
    if (!meta?.id) {
      throw new Error(`会话 ${id} 的首段缺少 session/created 元数据；首段可能缺失或损坏，拒绝加载。`);
    }
    const s = new Session(meta, active, options, sealed);

    // 已封存段：严格恢复（sha256 已在上面统一校验过）
    for (const seg of sealed) {
      const file = path.join(SESSIONS_DIR, seg.archiveFile ?? seg.file);
      for (const raw of readEventLinesStrict(file)) {
        s.loadEvent(s.normalizeEvent(raw as SessionEvent, seg.segmentId, seg.endAt));
      }
    }

    // 活动段：seq 继续；旧日志（无 manifest）也走这里，segmentId=1
    const activeSegmentId = (sealed.at(-1)?.segmentId ?? 0) + 1;
    s._segmentId = activeSegmentId;
    s._segmentStartSeq = s.events.length;
    let activeBytes = 0;
    if (fs.existsSync(active)) {
      activeBytes = fs.statSync(active).size;
      const fallbackAt = new Date(fs.statSync(active).mtimeMs).toISOString();
      for (const raw of readEventLinesStrict(active)) {
        s.loadEvent(s.normalizeEvent(raw as SessionEvent, activeSegmentId, fallbackAt));
      }
    }
    s.persistedBytes = activeBytes;
    s.activeBytes = activeBytes;

    // 最后的完整性检查：seq 必须连续（缺行/重复都拒绝，避免后续 append 写出重复 seq）
    for (let i = 0; i < s.events.length; i++) {
      if (s.events[i]!.seq !== i) {
        throw new Error(`会话 ${id} 事件 seq 不连续：索引 ${i} 处是 seq ${s.events[i]!.seq}，拒绝加载。`);
      }
    }
    return s;
  }

  /** 旧事件（没有 at/eventId/segmentId）加载时在内存里补齐；磁盘上不改旧行。 */
  private normalizeEvent(event: SessionEvent, segmentId: number, fallbackAt: string): SessionEvent {
    const data = event.data ?? {};
    const fromData = [data.at, data.createdAt, data.timestamp, data.updatedAt].find(
      (v): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)),
    );
    const at = typeof event.at === "string" && Number.isFinite(Date.parse(event.at)) ? event.at : fromData ?? fallbackAt;
    const normalized: SessionEvent = {
      ...event,
      at,
      eventId: typeof event.eventId === "string" && event.eventId.length > 0 ? event.eventId : `${this.id}:${segmentId}:${event.seq}`,
      segmentId: typeof event.segmentId === "number" ? event.segmentId : segmentId,
    };
    if (typeof normalized.checksum === "string" && normalized.checksum.length > 0) {
      const actual = sessionEventChecksum(normalized);
      if (actual !== normalized.checksum) {
        throw new Error(
          `会话 ${this.id} 事件 seq=${normalized.seq} 自校验失败（checksum ${actual.slice(0, 8)}… != ${normalized.checksum.slice(0, 8)}…）。` +
            "该段可能被修改/损坏；请从备份恢复。",
        );
      }
    }
    return normalized;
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
    const names = fs
      .readdirSync(SESSIONS_DIR)
      .filter((f) => f.endsWith(".jsonl") && !isSealedSegmentName(f));
    const rows: Array<NonNullable<ReturnType<typeof Session.list>[number]>> = [];
    for (const name of names) {
      const id = name.slice(0, -".jsonl".length);
      const files = sessionLogPaths(id);
      if (files.length === 0) continue;
      try {
        let meta: SessionMeta | undefined;
        let preview = "";
        let events = 0;
        let updatedAt = 0;
        for (const file of files) {
          const stat = fs.statSync(file);
          updatedAt = Math.max(updatedAt, stat.mtimeMs);
          const lines = readEventLines(file);
          events += lines.length;
          if (!meta) {
            const m = lines[0]?.data.meta as SessionMeta | undefined;
            if (m?.id) meta = m;
          }
          if (!preview) {
            for (const raw of lines) {
              if (raw.type !== "user/message") continue;
              const msg = raw.data.message as Message | undefined;
              const text = (msg?.content ?? [])
                .filter((b) => b.type === "text")
                .map((b) => (b as { text: string }).text)
                .join(" ");
              if (text) {
                preview = text.slice(0, 60);
                break;
              }
            }
          }
        }
        if (!meta?.id) continue;
        rows.push({
          id: meta.id,
          model: meta.model,
          updatedAt: new Date(updatedAt).toISOString(),
          events,
          preview,
          ...(meta.parent ? { parent: meta.parent } : {}),
          ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
        });
      } catch {
        /* 坏会话跳过：列表不该因为一条坏文件整体失败 */
      }
    }
    return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
    const result = this.append("anchor/retract", { seq, reason: opts.reason, by: opts.by, at: new Date().toISOString() });
    // 撤回改变的是**投影内容**（deriveEventMessage 对已撤回锚点返回 null），
    // 而投影是增量缓存的：不清内容代数，模型会一直看到一条"已撤回的约束"。
    // 而 isProtected 已按日志算出 false —— 同一条节点在两个层给出相反答案。
    this.contentGeneration++;
    return result;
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
    this.maybeRotateSegment(type, surfaceOp);
    // 大工具结果外置：日志只存引用+预览，投影时按引用读回全文（模型仍看到完整内容）
    let eventData = data;
    if (type === "tool/result" && typeof data.content === "string" && data.content.length > BLOB_THRESHOLD_CHARS) {
      const blob = saveBlob(data.content);
      eventData = {
        ...data,
        content: `${data.content.slice(0, 1200)}\n…[大结果已外置到 blob ${blob.id}，投影时自动展开]`,
        blob,
      };
    }
    const at = this.clock().toISOString();
    const segmentId = this._segmentId;
    const event: SessionEvent = {
      seq: this.events.length,
      type,
      data: eventData,
      at,
      eventId: `${this.id}:${segmentId}:${this.events.length}`,
      segmentId,
    };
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

    // 先落盘、再改内存：真源写失败时 append 必须失败，不能在内存里假装成功。
    // checksum 必须在 surfaceOp 也确定之后算，否则加载重算会不一致。
    event.checksum = sessionEventChecksum(event);
    this.persistEvent(event);
    this.events.push(event);
    this.applySurface(event);
    this.trackState(event);
    this.onAppend?.(event, shadowed);
    this.maybeRotateAfter(event);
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
      if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
        throw new Error(
          `加载/写入时发现坏的 replace：seq=${event.seq} 指向的 surface 区间 [${event.surfaceOp.startSeq}, ${event.surfaceOp.endSeq}] 不存在或顺序错误`,
        );
      }
      const shadowed = this._nodes.slice(startIdx, endIdx + 1);
      const missing = shadowed.filter((seq) => !event.surfaceOp!.sourceEventSeqs.includes(seq));
      if (missing.length > 0) {
        throw new Error(`加载/写入时发现坏的 replace：seq=${event.seq} 的 sourceEventSeqs 漏了 ${missing.join(",")}`);
      }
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
      const bytes = Buffer.byteLength(line, "utf8");
      this.persistedBytes += bytes;
      this.activeBytes += bytes;
    } catch (err) {
      throw new Error(
        `会话 ${this.id} 真源落盘失败（${this.filePath}）：${err instanceof Error ? err.message : String(err)}。` +
          "本次写入已中止，内存状态未推进；请检查磁盘/权限后重试。",
      );
    }
  }

  // ─────────────────────── 分段（真源拆分） ───────────────────────

  /**
   * 是否该封段。
   *
   * 规则：**条数 OR 字节**任一达标；并且尽量只在用户轮次开始处切，避免把
   * assistant(tool_use) 和 tool/result 拆到两个文件里。超过硬上限（128MiB）时，
   * 即使不在轮次边界也强制封段——防止单文件无限制膨胀。
   */
  private maybeRotateSegment(type: string, surfaceOp?: SurfaceOp): void {
    if (!this.filePath || this.rotating) return;
    // 带 replace 的事件（压缩写入的摘要替换）绝不能触发封段：
    // replace 的 startSeq/endSeq 指向旧段 surface，跨段会破坏投影。
    if (surfaceOp?.op === "replace") return;
    const count = this.events.length - this._segmentStartSeq;
    const overLimit = count >= this.segmentMaxEvents || this.activeBytes >= this.segmentMaxBytes;
    if (!overLimit) return;
    // 还有未完成的多工具调用 → 等整批结果落完再封段，绝不把 call/result 拆开
    if (this.pendingToolCalls().length > 0) return;
    // 只允许在用户轮次开始处封段：宁可文件暂时超过大小阈值，也不能把
    // assistant(tool_use) 和它的 tool_result 拆到两个文件里。
    const boundary = type === "user/message" || type === "developer/message";
    if (!boundary) return;
    this.rotateSegment();
  }

  /** 最新一条 assistant 消息里的 tool-call 中，还没有对应 tool/result 的 callId。 */
  private pendingToolCalls(): string[] {
    let lastAssistant = -1;
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i]!.type === "assistant/message") {
        lastAssistant = i;
        break;
      }
    }
    if (lastAssistant === -1) return [];
    const msg = this.events[lastAssistant]!.data.message as Message | undefined;
    const calls = (msg?.content ?? []).filter(
      (b): b is Extract<Block, { type: "tool-call" }> => b.type === "tool-call",
    );
    if (calls.length === 0) return [];
    const answered = new Set<string>();
    for (let i = lastAssistant + 1; i < this.events.length; i++) {
      const e = this.events[i]!;
      if (e.type === "tool/result" && typeof e.data.callId === "string") answered.add(e.data.callId);
    }
    return calls.filter((c) => !answered.has(c.id)).map((c) => c.id);
  }

  /**
   * 硬上限的"事后封段"：等一条**安全事件**写完之后再封（tool/result 之后，
   * 或一条不带 tool-call 的 assistant 文本之后）。这样长工具循环不会把单文件撑爆，
   * 同时绝不会把 assistant(tool_use) 和 tool/result 拆开。
   */
  private maybeRotateAfter(event: SessionEvent): void {
    if (!this.filePath || this.rotating) return;
    if (this.activeBytes < this.segmentMaxBytes) return;
    if (event.type === "tool/result") {
      if (this.pendingToolCalls().length > 0) return;
      this.rotateSegment();
      return;
    }
    if (event.type === "assistant/message") {
      const msg = event.data.message as Message | undefined;
      if (msg && !msg.content.some((b) => b.type === "tool-call") && this.pendingToolCalls().length === 0) {
        this.rotateSegment();
      }
    }
  }

  private rotateSegment(): void {
    if (!this.filePath) return;
    const active = this.filePath;
    if (!fs.existsSync(active)) return;
    const count = this.events.length - this._segmentStartSeq;
    if (count <= 0) return;

    const fromSegment = this._segmentId;
    const toSegment = this._segmentId + 1;
    const bytes = fs.statSync(active).size;
    const sha256 = fileSha256(active);
    const first = this.events[this._segmentStartSeq]!;
    const last = this.events[this.events.length - 1]!;
    const handoffText = this.buildHandoffText(fromSegment, toSegment);
    const name = segmentFileName(this.id, fromSegment);
    const sealedInfo: SegmentInfo = {
      segmentId: fromSegment,
      file: name,
      startSeq: this._segmentStartSeq,
      endSeq: this.events.length - 1,
      startAt: first.at ?? this.clock().toISOString(),
      endAt: last.at ?? this.clock().toISOString(),
      bytes,
      sha256,
      status: "sealed",
    };

    // 先写 pending manifest，再 rename：崩溃后加载能认出"已 rename 但未登记"的段。
    writeManifest({
      sessionId: this.id,
      version: 1,
      segments: [...this.sealed],
      pending: sealedInfo,
      updatedAt: this.clock().toISOString(),
    });
    sealActiveFile(this.id, fromSegment);
    this.sealed.push(sealedInfo);
    writeManifest({
      sessionId: this.id,
      version: 1,
      segments: [...this.sealed],
      updatedAt: this.clock().toISOString(),
    });

    this._segmentId = toSegment;
    this._segmentStartSeq = this.events.length;
    this.activeBytes = 0;
    this.persistedBytes = 0;

    // 新段第一条：跨段交接（投影从新段开始也不丢摘要/锚点/任务）
    this.rotating = true;
    try {
      this.append(
        "segment/handoff",
        {
          handoff: {
            fromSegment,
            toSegment,
            at: this.clock().toISOString(),
            lastSeq: this.events.length - 1,
            text: handoffText,
          },
        },
        { op: "append" },
      );
    } finally {
      this.rotating = false;
    }
  }

  /** 生成跨段交接文本：摘要链 + 锚点 + 目标/任务/问题状态 + 上轮结尾。 */
  handoffText(toSegment: number = this._segmentId + 1): string {
    return this.buildHandoffText(this._segmentId, toSegment);
  }

  /**
   * 章节化：从当前会话的 handoff 快照开一条新会话（Continue-As-New 的落地）。
   * 旧会话不删、可归档；新章节只带交接快照，不再重放旧日志。
   */
  static createChapter(source: Session, persist = true, options: SessionOptions = {}): Session {
    const id = `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const meta: SessionMeta = {
      id,
      model: source.meta.model,
      cwd: source.meta.cwd,
      createdAt: new Date().toISOString(),
      chapterOf: source.id,
    };
    const s = new Session(meta, persist ? sessionActivePath(id) : undefined, options);
    s.append("session/created", { meta });
    s.append(
      "segment/handoff",
      {
        handoff: {
          fromSegment: source.segmentId,
          toSegment: 1,
          at: s.clock().toISOString(),
          lastSeq: source.logLength - 1,
          fromSession: source.id,
          text: `【章节续接】来自会话 ${source.id} 的交接。\n${source.handoffText()}`,
        },
      },
      { op: "append" },
    );
    return s;
  }

  private buildHandoffText(fromSegment: number, toSegment: number): string {
    const parts: string[] = [
      `【分段交接】旧日志第 ${fromSegment} 段（seq 0..${this.events.length - 1}）即将封存，本段是第 ${toSegment} 段。`,
      "以下是继续工作必须知道的内容；更早的原文在封存段里，可按 seq/日期回查。",
    ];

    // 最近摘要链
    const summaries: string[] = [];
    for (let i = this.events.length - 1; i >= 0 && summaries.length < 2; i--) {
      const e = this.events[i]!;
      if (e.type !== "compaction/summary") continue;
      const summary = typeof e.data.summary === "string" ? e.data.summary.trim() : "";
      if (summary) summaries.unshift(summary.slice(0, 1800));
    }
    if (summaries.length > 0) {
      parts.push("## 最近摘要", ...summaries.map((s) => s.trim()));
    }

    // 当前锚点（不可忘的约束）
    const anchors = this.activeAnchors();
    if (anchors.length > 0) {
      parts.push("## 生效约束（锚点）", ...anchors.map((a) => `- ${a.content}（seq=${a.seq}）`));
    }

    // 目标/任务/计划/问题等状态：每种类型取最新一条
    const statePrefixes = ["goal/", "todo/", "plan/", "question/", "approval/", "task/"];
    const seenPrefix = new Set<string>();
    const stateLines: string[] = [];
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i]!;
      const prefix = statePrefixes.find((p) => e.type.startsWith(p));
      if (!prefix || seenPrefix.has(prefix)) continue;
      seenPrefix.add(prefix);
      stateLines.push(`- ${e.type}: ${JSON.stringify(e.data).slice(0, 600)}`);
    }
    if (stateLines.length > 0) parts.push("## 当前目标/任务/问题", ...stateLines.reverse());

    // 待回答问题：用问题状态折叠（open + continued 都算未答；pending/超时问题仍可迟到回答）
    const activeQuestions = foldQuestions(this.events).active.slice(-5);
    if (activeQuestions.length > 0) {
      parts.push(
        "## 待回答问题（用户还没答）",
        ...activeQuestions.map(
          (q) => `- callId=${q.callId} state=${q.state} questions=${JSON.stringify(q.questions).slice(0, 700)}`,
        ),
      );
    }

    // 上轮结尾：最近 user + assistant 各一条
    const tail: string[] = [];
    let seenUser = false;
    let seenAssistant = false;
    for (let i = this.events.length - 1; i >= 0 && (!seenUser || !seenAssistant); i--) {
      const e = this.events[i]!;
      if (e.type === "user/message" && !seenUser) {
        seenUser = true;
        const m = this.deriveEventMessage(e);
        const text = (m?.content ?? [])
          .filter((b) => b.type === "text")
          .map((b) => (b as { text: string }).text)
          .join("\n");
        if (text) tail.push(`用户：${text.slice(0, 800)}`);
      } else if (e.type === "assistant/message" && !seenAssistant) {
        seenAssistant = true;
        const m = this.deriveEventMessage(e);
        const text = (m?.content ?? [])
          .filter((b) => b.type === "text")
          .map((b) => (b as { text: string }).text)
          .join("\n");
        if (text) tail.push(`助手：${text.slice(0, 800)}`);
      }
    }
    if (tail.length > 0) parts.push("## 上轮结尾", ...tail.reverse());
    return parts.join("\n").slice(0, 6000);
  }

  get segmentId(): number {
    return this._segmentId;
  }

  /** 按日期（YYYY-MM-DD）取事件；旧日志没有 at 时已在加载时补近似值。 */
  eventsOnDate(date: string): SessionEvent[] {
    const day = date.slice(0, 10);
    return this.events.filter((e) => typeof e.at === "string" && e.at.slice(0, 10) === day);
  }

  /** 按时间区间取事件（ISO 字符串比较即可，均为 UTC ISO）。 */
  eventsBetween(fromIso: string, toIso: string): SessionEvent[] {
    return this.events.filter(
      (e) => typeof e.at === "string" && e.at >= fromIso && e.at <= toIso,
    );
  }

  get segmentManifest(): SegmentManifest {
    return { sessionId: this.id, version: 1, segments: [...this.sealed], updatedAt: this.clock().toISOString() };
  }

  /** 把已封存段 gzip 冷归档（原文件移走，manifest 记 archiveFile）；不影响读取。 */
  archiveSegments(): { archived: number; bytesBefore: number; bytesAfter: number } {
    if (!this.filePath) return { archived: 0, bytesBefore: 0, bytesAfter: 0 };
    const result = archiveSealedSegments(this.id);
    const manifest = readManifest(this.id);
    if (manifest) this.sealed = [...manifest.segments];
    return result;
  }

  // ─────────────────────── 压缩台账（L0 只准消费一次） ───────────────────────

  /**
   * 压缩台账。优先读 <id>.compactions.jsonl；旧会话没有台账时，从日志里的
   * compaction/summary 事件派生（只读，不写盘），这样老会话也能被审计。
   */
  get compactionLedger(): CompactionLedgerRecord[] {
    if (this.ledgerCache) return this.ledgerCache;
    const file = sessionLedgerPath(this.id);
    if (fs.existsSync(file)) {
      const rows: CompactionLedgerRecord[] = [];
      for (const raw of readEventLines(file)) {
        const rec = raw as unknown as CompactionLedgerRecord;
        if (rec?.id && Array.isArray(rec.regions)) rows.push(rec);
      }
      if (rows.length > 0) {
        this.ledgerCache = rows;
        return rows;
      }
    }
    // 从历史 summary 事件派生：每条 summary 记录自己遮蔽的区域
    const derived: CompactionLedgerRecord[] = [];
    for (const e of this.events) {
      if (e.type !== "compaction/summary") continue;
      const seqs = Array.isArray(e.data.shadowedSeqs) ? e.data.shadowedSeqs.map(Number).filter(Number.isFinite) : [];
      if (seqs.length === 0) continue;
      const startSeq = Math.min(...seqs);
      const endSeq = Math.max(...seqs);
      derived.push({
        id: `cmp_legacy_${e.seq}`,
        type: "compaction/ledger",
        at: e.at ?? this.clock().toISOString(),
        startSeq,
        endSeq,
        regions: [{ startSeq, endSeq }],
        summarySeqs: [e.seq],
        artifact: "summary",
        version: 1,
        status: "committed",
      });
    }
    this.ledgerCache = derived;
    return derived;
  }

  /** 返回与给定区间重叠的已提交压缩记录（用于"同一段日志只消费一次"的硬校验）。 */
  findCompactionOverlap(startSeq: number, endSeq: number): CompactionLedgerRecord | undefined {
    return this.compactionLedger.find(
      (rec) =>
        rec.status === "committed" &&
        rec.regions.some((r) => Math.max(startSeq, r.startSeq) <= Math.min(endSeq, r.endSeq)),
    );
  }

  /** 压缩前硬校验：每个 region 都不能与已提交区间重叠；重叠直接拒绝，绝不能先写日志再告警。 */
  assertCompactionAvailable(regions: Array<{ startSeq: number; endSeq: number }>): void {
    for (const region of regions) {
      const overlap = this.findCompactionOverlap(region.startSeq, region.endSeq);
      if (overlap) {
        throw new Error(
          `压缩拒绝：区间 ${region.startSeq}..${region.endSeq} 与已消费记录 ${overlap.id}（${overlap.startSeq}..${overlap.endSeq}）重叠。` +
            "同一段日志只允许被压缩一次。",
        );
      }
    }
  }

  /** 压缩成功后落一条台账。台账写文件失败不反转已提交的压缩，但会抛给调用方记录。 */
  recordCompaction(record: Omit<CompactionLedgerRecord, "id" | "at" | "version" | "status">): CompactionLedgerRecord {
    // compact() 是先写 summary 事件、再记账；此时 compactionLedger 的派生缓存里
    // 会把**本次刚写的 summary** 当成一条 legacy 记录，导致自己和自己冲突。
    // 记账时先排除 summarySeqs 与本次重叠的派生记录，再检查历史区间重叠。
    const currentSummary = new Set(record.summarySeqs);
    const baseLedger = this.compactionLedger.filter(
      (rec) => !rec.summarySeqs.some((seq) => currentSummary.has(seq)),
    );
    const overlap = baseLedger.find(
      (rec) =>
        rec.status === "committed" &&
        rec.regions.some((r) => Math.max(record.startSeq, r.startSeq) <= Math.min(record.endSeq, r.endSeq)),
    );
    if (overlap) {
      throw new Error(
        `压缩台账冲突：区间 ${record.startSeq}..${record.endSeq} 与已提交记录 ${overlap.id}（${overlap.startSeq}..${overlap.endSeq}）重叠。` +
          "同一段日志不允许被重复消费。",
      );
    }
    const rec: CompactionLedgerRecord = {
      ...record,
      id: `cmp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      type: "compaction/ledger",
      at: this.clock().toISOString(),
      version: (baseLedger.at(-1)?.version ?? 1),
      status: "committed",
    };
    this.ledgerCache = [...baseLedger, rec];
    this.persistLedger(this.ledgerCache);
    return rec;
  }

  private persistLedger(rows: readonly CompactionLedgerRecord[]): void {
    if (!this.filePath) return; // 内存会话（测试/派生）不写盘
    try {
      const file = sessionLedgerPath(this.id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      fs.renameSync(tmp, file);
    } catch {
      /* 台账写失败不影响对话；错误由调用方通过返回值/日志处理 */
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
      case "segment/handoff": {
        const handoff = event.data.handoff as { text?: unknown } | undefined;
        const text = typeof handoff?.text === "string" ? handoff.text.trim() : "";
        if (!text) return null;
        return { role: "user", content: [{ type: "text", text }] };
      }
      case "tool/result": {
        const images = readImageMetas(event.data.images);
        const blob = event.data.blob as { id?: unknown } | undefined;
        const blobContent = typeof blob?.id === "string" ? readBlob(blob.id) : undefined;
        const block: Block = {
          type: "tool-result",
          toolCallId: event.data.callId as string,
          content:
            blobContent ??
            (typeof blob?.id === "string"
              ? `${String(event.data.content ?? "")}\n[警告：blob ${blob.id} 缺失/损坏，以上只是预览，未拿到完整工具结果]`
              : (event.data.content as string)),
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
