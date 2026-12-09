/**
 * 记忆层（L3 身份画像 / L2 场景记忆 / L1 原子记忆）。
 *
 * ============================================================================
 * 一、它和日志、surface 的关系
 * ============================================================================
 *
 * 日志是唯一真源，surface 是"这一轮模型看到什么"的投影。
 * **记忆是第二种投影**：从日志（L0）里逐级提炼，落到磁盘，跨会话累积。
 *
 *   events.jsonl (真源，只追加)
 *        ├── surface 投影  → 这一轮看到什么（短命，压缩就变）
 *        └── memory 投影   → L1/L2/L3 落盘（长命，跨会话）
 *
 * 关键：**只有 L3 常驻上下文**。L2/L1 一律按需检索 ——
 * 人不会每天想自己的一生，只会想今天要干什么。常驻太多等于慢性撑爆窗口。
 *
 * ============================================================================
 * 二、三层各管什么
 * ============================================================================
 *
 *   L3 身份画像   ≤1200 字符，常驻注入。回答"我是谁、我们是什么关系、现在哪个阶段"
 *   L2 场景记忆   一个客户/一件事一篇，500~3000 字。回答"这件事走到哪了"
 *   L1 原子记忆   一行一条事实。**由第一次压缩产出**（原文即将离开视野时蒸馏）
 *
 * 访问深度和技能一样是"渐进披露"：
 *   L3 常驻 → memory_recall 搜 L2 → memory_search 搜 L1 → memory_trace 回到 L0 原文
 *
 * ============================================================================
 * 三、为什么要溯源，但默认不显示
 * ============================================================================
 *
 * 每条记忆带 sourceSeqs（指回 session + seq 区间）和 promptVersion（哪个提炼版本产的）。
 * 平时**完全不出现在上下文里**（省 token）；只有在"这条记忆可疑"时才 memory_trace 展开，
 * 直接给出 sessionId:seq，配合已有的 session_read 就能回看原文。
 * 这是抄腾讯那套"生成溯源"的精华，但不搬它的进程。
 *
 * ============================================================================
 * 四、记忆治理（P2：只追加不失效 / 只覆盖不保留历史）
 * ============================================================================
 *
 * 记忆不是"写完就不管"的流水账。事实会被推翻、场景会变冷、库会无限涨 —— 所以：
 *
 * **L1 对账（不物理删除）**
 *   - `supersedeL1(oldIds, newFact)`：新事实进正式库，旧条目打 `invalidAt` +
 *     `supersededBy`，正文原样保留（可溯源、可审计）。
 *   - `invalidateL1(ids)`：只失效，不产生新事实。
 *   - 检索默认排除失效条目；显式 includeInvalid 时重度降权（0.15）。
 *   - 候选池里的条目同样可失效，失效候选不会再被 promote / autoPromote 转正。
 *
 * **L1 上界（热库有界）**
 *   - `archiveL1({olderThanDays})` 把 **absorbed 且超过 TTL** 的条目挪到
 *     `L1-archive-YYYY-MM.jsonl`（按 createdAt 分月），保留 id/sourceSeqs。
 *   - 候选池是蒸馏待审队列，archive **永远不碰**（不把候选池误删）。
 *   - 归档条目仍可 `traceMemory` 溯源；`readL1Archive` 读回。
 *
 * **L2 版本与冷场景**
 *   - 每次正文变化 → `revision + 1`；旧版本以 `L2Revision` 快照进 index 的
 *     `history`（含 revision/validFrom/validTo/supersededBy），旧正文快照留
 *     `L2/.history/<role>/<client>.r<N>.md`，有上界（只留最近 L2_HISTORY_MAX 版）。
 *   - `sourceL1Ids` **累计合并**：更新只增不减，L2→L1→L0 链路不会被一次覆盖切断。
 *   - `retireL2` 标冷场景（不参与默认召回，正文仍可读）；`archiveL2` 进一步把正文
 *     移到 `L2-archive/<role>/<client>.md`（索引仍保留，可溯源）。
 *   - 手工 L2（promptVersion=manual / 无 L1 来源）是允许的例外：不因为它没有
 *     sourceL1Ids 就丢弃它，版本与冷场景治理照常工作。
 *
 * **容错与落盘**
 *   - 所有新函数不 throw：文件不存在、坏行、旧元数据缺字段都按默认值处理。
 *   - 所有重写/新写走 `tmp + rename` 原子落盘；追加型归档文件也整文件原子替换。
 */

import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./paths.ts";

/** 记忆目录：默认 <项目根>/memory，可用 HARNESS_MEMORY_DIR 覆盖。 */
export const MEMORY_DIR = process.env.HARNESS_MEMORY_DIR
  ? path.resolve(process.env.HARNESS_MEMORY_DIR)
  : path.join(PROJECT_ROOT, "memory");

/** L3 身份画像的硬上限（字符）。超了不是截断，是**拒绝写入** —— 画像越长越没人读。 */
export const L3_MAX_CHARS = 1200;
/** 单条 L1 原子记忆的上限（字符）。原子记忆就该是一句话。 */
export const L1_TEXT_MAX_CHARS = 200;
/** L1 归档默认 TTL（天）：absorbed 且超过这个天数的条目才进冷归档。 */
export const L1_ARCHIVE_TTL_DAYS = 30;
/** L2 index 里每篇场景最多保留多少个旧版本快照（防止索引无限涨）。 */
export const L2_HISTORY_MAX = 20;
/** 一天有多少毫秒（归档 TTL 计算用）。 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** 角色名规则：小写字母数字与连字符（会拼进路径，必须挡住 ../）。 */
const ROLE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** 客户名规则：同上，额外允许下划线（客户名常用）。 */
const CLIENT_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5_-]{0,63}$/;
/** L1 归档文件名规则（按 createdAt 的 UTC 月份分文件）。 */
const L1_ARCHIVE_RE = /^L1-archive-(\d{4}-\d{2})\.jsonl$/;

export type MemoryLayer = "l1" | "l2" | "l3";

/** 溯源指针：指向日志里的某一段。 */
export interface SourceRef {
  session: string;
  start: number;
  end: number;
}

/** L1 原子记忆：一行一条事实。 */
export interface AtomicMemory {
  id: string;
  layer: "l1";
  /** 关键词条目：正文就是关键词本身；结论条目：一句话结论/事实 */
  kind?: "keyword" | "conclusion";
  text: string;
  tags: string[];
  /**
   * 关键词（蒸馏产出，用于按关键词聚合成 L2 场景）。
   * 关键词条目里通常只有自己；旧数据为空数组（看板回退显示 tags）。
   */
  keywords?: string[];
  /** 关键词条目的一句话说明（仅 kind=keyword 时有值） */
  note?: string;
  /** 所属角色（sales / dev / ...）；空表示团队级 */
  role?: string;
  /** 所属客户，用于把同一家客户的事实聚起来 */
  client?: string;
  sourceSeqs: SourceRef[];
  /** 产生这条记忆的提炼版本，用于"记忆变味时定位是哪个版本的问题" */
  promptVersion: string;
  createdAt: string;
  /** 被 L2 引用过：召回时降权（细节已被场景记忆吸收，不必反复出现） */
  absorbed?: boolean;
  /** 被哪条新事实替代（旧条目不删除，只标记；默认检索排除） */
  supersededBy?: string;
  /** 失效时间（ISO）。有值 = 失效条目，默认检索不返回 */
  invalidAt?: string;
  /** 失效原因：superseded / invalidated / ... */
  invalidReason?: string;
  /** 归档时间：已移出热库（L1-archive-YYYY-MM.jsonl），读热库时不会出现 */
  archivedAt?: string;
}

/** L2 的一个历史版本快照（只存索引级元数据；正文快照另存文件）。 */
export interface L2Revision {
  revision: number;
  title: string;
  summary: string;
  tags: string[];
  /** 这一版的关键词（用于按关键词维度检索与看板展示） */
  keywords?: string[];
  updatedAt: string;
  /** 本版本开始生效的时间 */
  validFrom?: string;
  /** 本版本被替代/退役的时间 */
  validTo?: string;
  /** 被哪一版替代，形如 l2_team_ACME#2 */
  supersededBy?: string;
  sourceL1Ids: string[];
  /** 旧正文快照路径（L2/.history/...；写盘失败时可能没有） */
  snapshotPath?: string;
  /** 如果这个旧版本当时已经被归档，指向归档正文 */
  archivedPath?: string;
}

/** L2 场景记忆的索引条目（正文在 memory/L2/<role>/<client>.md）。 */
export interface SceneMemoryMeta {
  id: string;
  layer: "l2";
  role?: string;
  client?: string;
  title: string;
  /** 摘要：只用于检索命中，不常驻上下文 */
  summary: string;
  tags: string[];
  /** 场景关键词（由 L1 关键词条目聚合而来，用于按维度召回） */
  keywords?: string[];
  path: string;
  updatedAt: string;
  sourceSeqs: SourceRef[];
  /** 这篇 L2 由哪些 L1 事实汇总而来（硬级联；**累计只增不减**，旧数据可能为空数组） */
  sourceL1Ids: string[];
  promptVersion: string;
  /** 当前版本号；旧数据缺失按 1 处理 */
  revision?: number;
  /** 本版本开始生效时间 */
  validFrom?: string;
  /** 本版本失效时间（仅历史快照与 retire 后有值） */
  validTo?: string;
  /** 被哪一版替代（历史快照用） */
  supersededBy?: string;
  /** 冷场景标记：不参与默认召回，正文仍可显式读 */
  retiredAt?: string;
  /** 冷场景退役原因 */
  retiredReason?: string;
  /** 冷场景归档后的正文路径 */
  archivedPath?: string;
  /** 旧版本快照（有上界 L2_HISTORY_MAX） */
  history?: L2Revision[];
}

/** L3 画像变更记录（可回滚）。 */
export interface L3HistoryEntry {
  at: string;
  scope: "team" | "role";
  role?: string;
  /** full = 整体替换；否则是变更说明 */
  reason: string;
  chars: number;
  previous?: string;
}

// ─────────────────────── 路径 ───────────────────────

export function memoryPaths(dir: string = MEMORY_DIR) {
  return {
    dir,
    teamL3: path.join(dir, "L3-team.md"),
    l3History: path.join(dir, "L3-history.jsonl"),
    roleL3Dir: path.join(dir, "L3-role"),
    l2Dir: path.join(dir, "L2"),
    /** L2 旧正文快照（随版本更新滚动保留，有上界） */
    l2HistoryDir: path.join(dir, "L2", ".history"),
    /** L2 冷场景归档正文 */
    l2ArchiveDir: path.join(dir, "L2-archive"),
    l2Index: path.join(dir, "L2-index.jsonl"),
    l1: path.join(dir, "L1.jsonl"),
    /** 待审的 L1 候选（自动蒸馏产物先落这里，人工确认后才进 L1.jsonl） */
    l1Candidates: path.join(dir, "L1-candidates.jsonl"),
  } as const;
}

/** L1 归档文件名（按 createdAt 的 UTC 月份）：L1-archive-YYYY-MM.jsonl。 */
export function l1ArchiveFile(month: string, dir: string = MEMORY_DIR): string {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`归档月份不合法："${month}"（要求 YYYY-MM）`);
  return path.join(dir, `L1-archive-${month}.jsonl`);
}

/** 列出全部 L1 归档文件（不存在目录/读失败 → 空数组，不抛）。 */
export function listL1ArchiveFiles(dir: string = MEMORY_DIR): string[] {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => L1_ARCHIVE_RE.test(f))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

function ensureDir(p: string): void {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * tmp + rename 原子落盘。
 *
 * 为什么不用 writeFileSync 直写：写到一半进程挂了/断电，留下的就是半截 JSONL ——
 * 记忆是派生投影，半截文件虽然能靠"坏行跳过"读，但会静默丢数据。
 * rename 在 Windows 上可以覆盖目标（MoveFileEx REPLACE_EXISTING），是这条路径的原子点。
 * rename 失败（文件被别的进程短暂占用等）才退化为直写：宁可丢原子性也别丢这次写入。
 */
function writeFileAtomic(file: string, body: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, body, "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 清临时文件失败不该掩盖原错误 */
    }
    try {
      fs.writeFileSync(file, body, "utf8");
    } catch {
      throw err;
    }
  }
}

function readFileIfExists(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    if (!fs.existsSync(file)) return undefined;
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验角色名并向内拼路径 —— 名字来自工具参数，必须先挡住 ../ 之类。 */
function rolePath(base: string, role: string): string {
  if (!ROLE_RE.test(role)) throw new Error(`角色名不合法："${role}"（要求小写字母/数字/连字符，1-32 位）`);
  return path.join(base, `${role}.md`);
}

function clientPath(base: string, role: string, client: string): string {
  if (!ROLE_RE.test(role)) throw new Error(`角色名不合法："${role}"`);
  if (!CLIENT_RE.test(client)) throw new Error(`客户名不合法："${client}"（不允许路径分隔符）`);
  return path.join(base, role, `${client}.md`);
}

// ─────────────────────── 旧数据归一化（缺字段按默认处理） ───────────────────────

const SOURCE_REFS_MAX = 200;

/** 单条 L1 最多带多少个关键词（看板按它聚合，太多就不是关键词了）。 */
const L1_KEYWORDS_MAX = 12;
const KEYWORD_MAX_CHARS = 40;

function normalizeKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = String(item ?? "").trim().replace(/\s+/g, " ");
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text.length > KEYWORD_MAX_CHARS ? text.slice(0, KEYWORD_MAX_CHARS) : text);
    if (out.length >= L1_KEYWORDS_MAX) break;
  }
  return out;
}

function normalizeKind(value: unknown): "keyword" | "conclusion" | undefined {
  return value === "keyword" || value === "conclusion" ? value : undefined;
}

function normalizeSourceRefs(value: unknown): SourceRef[] {
  if (!Array.isArray(value)) return [];
  const out: SourceRef[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.session !== "string") continue;
    const start = Number(item.start);
    const end = Number(item.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    out.push({ session: item.session, start, end });
    if (out.length >= SOURCE_REFS_MAX) break;
  }
  return out;
}

/**
 * 把一行历史 L1 补成完整形状。
 * 旧库（P2 之前）没有 supersededBy/invalidAt/archivedAt；更早的甚至没有 tags/sourceSeqs。
 * 这里**原地补齐**（保留未知扩展字段），读路径上不因为缺字段崩。
 */
function normalizeAtomicMemory(raw: unknown, fallbackId?: string): AtomicMemory | undefined {
  if (!isRecord(raw)) return undefined;
  const text = typeof raw.text === "string" ? raw.text : "";
  const id = typeof raw.id === "string" && raw.id ? raw.id : fallbackId;
  if (!id || !text.trim()) return undefined;
  const m = raw as unknown as AtomicMemory;
  m.id = id;
  m.layer = "l1";
  m.text = text;
  m.tags = Array.isArray(raw.tags) ? raw.tags.map((t) => String(t)) : [];
  m.keywords = normalizeKeywords(raw.keywords);
  const kind = normalizeKind(raw.kind);
  if (kind) m.kind = kind;
  else delete m.kind;
  if (typeof raw.note === "string" && raw.note.trim()) m.note = raw.note.trim().slice(0, 120);
  else delete m.note;
  m.sourceSeqs = normalizeSourceRefs(raw.sourceSeqs);
  m.promptVersion = typeof raw.promptVersion === "string" ? raw.promptVersion : "legacy";
  m.createdAt = typeof raw.createdAt === "string" ? raw.createdAt : "";
  m.absorbed = raw.absorbed === true || raw.absorbed === 1;
  if (typeof raw.supersededBy !== "string") delete m.supersededBy;
  if (typeof raw.invalidAt !== "string") delete m.invalidAt;
  if (typeof raw.invalidReason !== "string") delete m.invalidReason;
  if (typeof raw.archivedAt !== "string") delete m.archivedAt;
  return m;
}

function normalizeL2Revision(raw: unknown): L2Revision | undefined {
  if (!isRecord(raw)) return undefined;
  const rawRevision = Number(raw.revision);
  const revision = Number.isFinite(rawRevision) && Math.trunc(rawRevision) >= 1 ? Math.trunc(rawRevision) : 1;
  return {
    revision,
    title: typeof raw.title === "string" ? raw.title : "",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t)) : [],
    keywords: normalizeKeywords(raw.keywords),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    ...(typeof raw.validFrom === "string" ? { validFrom: raw.validFrom } : {}),
    ...(typeof raw.validTo === "string" ? { validTo: raw.validTo } : {}),
    ...(typeof raw.supersededBy === "string" ? { supersededBy: raw.supersededBy } : {}),
    sourceL1Ids: Array.isArray(raw.sourceL1Ids) ? raw.sourceL1Ids.filter((x): x is string => typeof x === "string") : [],
    ...(typeof raw.snapshotPath === "string" ? { snapshotPath: raw.snapshotPath } : {}),
    ...(typeof raw.archivedPath === "string" ? { archivedPath: raw.archivedPath } : {}),
  };
}

/**
 * 把一行历史 L2 索引补成完整形状。
 * 旧索引没有 revision/history/validFrom/retiredAt —— 一律按默认值处理（revision=1、非冷场景）。
 */
function normalizeSceneMeta(raw: unknown, fallbackId?: string): SceneMemoryMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === "string" && raw.id ? raw.id : fallbackId;
  if (!id) return undefined;
  const rawRevision = Number(raw.revision);
  const revision = Number.isFinite(rawRevision) && Math.trunc(rawRevision) >= 1 ? Math.trunc(rawRevision) : 1;
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : "";
  const meta = raw as unknown as SceneMemoryMeta;
  meta.id = id;
  meta.layer = "l2";
  meta.title = typeof raw.title === "string" ? raw.title : "（未命名场景）";
  meta.summary = typeof raw.summary === "string" ? raw.summary : "";
  meta.tags = Array.isArray(raw.tags) ? raw.tags.map((t) => String(t)) : [];
  meta.keywords = normalizeKeywords(raw.keywords);
  meta.path = typeof raw.path === "string" ? raw.path : "";
  meta.updatedAt = updatedAt;
  meta.revision = revision;
  meta.sourceSeqs = normalizeSourceRefs(raw.sourceSeqs);
  meta.sourceL1Ids = Array.isArray(raw.sourceL1Ids)
    ? raw.sourceL1Ids.filter((x): x is string => typeof x === "string")
    : [];
  meta.promptVersion = typeof raw.promptVersion === "string" ? raw.promptVersion : "legacy";
  if (typeof raw.validFrom === "string") meta.validFrom = raw.validFrom;
  else meta.validFrom = updatedAt;
  if (typeof raw.role === "string") meta.role = raw.role;
  else delete meta.role;
  if (typeof raw.client === "string") meta.client = raw.client;
  else delete meta.client;
  if (typeof raw.validTo === "string") meta.validTo = raw.validTo;
  else delete meta.validTo;
  if (typeof raw.supersededBy === "string") meta.supersededBy = raw.supersededBy;
  else delete meta.supersededBy;
  if (typeof raw.retiredAt === "string") meta.retiredAt = raw.retiredAt;
  else delete meta.retiredAt;
  if (typeof raw.retiredReason === "string") meta.retiredReason = raw.retiredReason;
  else delete meta.retiredReason;
  if (typeof raw.archivedPath === "string") meta.archivedPath = raw.archivedPath;
  else delete meta.archivedPath;
  if (Array.isArray(raw.history)) {
    const history = raw.history.map(normalizeL2Revision).filter((x): x is L2Revision => Boolean(x));
    if (history.length > 0) meta.history = history;
    else delete meta.history;
  } else {
    delete meta.history;
  }
  return meta;
}

// ─────────────────────── L3：身份画像 ───────────────────────

export function readTeamL3(dir: string = MEMORY_DIR): string | undefined {
  const file = memoryPaths(dir).teamL3;
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, "utf8").trim();
  return text || undefined;
}

export function readRoleL3(role: string, dir: string = MEMORY_DIR): string | undefined {
  if (!ROLE_RE.test(role)) return undefined;
  const file = rolePath(memoryPaths(dir).roleL3Dir, role);
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, "utf8").trim();
  return text || undefined;
}

export interface L3WriteResult {
  ok: boolean;
  chars: number;
  reason?: string;
}

/**
 * 写 L3 画像。**超长直接拒绝，不静默截断** ——
 * 截断的画像会丢掉结尾，而结尾通常是"当前阶段"，那正是最该记住的部分。
 */
export function writeL3(
  content: string,
  opts: { role?: string; reason?: string; dir?: string } = {},
): L3WriteResult {
  const dir = opts.dir ?? MEMORY_DIR;
  const text = content.trim();
  if (!text) return { ok: false, chars: 0, reason: "内容为空" };
  if (text.length > L3_MAX_CHARS) {
    return {
      ok: false,
      chars: text.length,
      reason: `L3 画像上限 ${L3_MAX_CHARS} 字符，当前 ${text.length} 字符。请精简：只留"我是谁/我们什么关系/现在哪个阶段"，细节放 L2。`,
    };
  }

  const paths = memoryPaths(dir);
  const previous = opts.role ? readRoleL3(opts.role, dir) : readTeamL3(dir);

  if (opts.role) {
    if (!ROLE_RE.test(opts.role)) return { ok: false, chars: 0, reason: `角色名不合法："${opts.role}"` };
    ensureDir(paths.roleL3Dir);
    fs.writeFileSync(rolePath(paths.roleL3Dir, opts.role), text + "\n", "utf8");
  } else {
    ensureDir(dir);
    fs.writeFileSync(paths.teamL3, text + "\n", "utf8");
  }

  // 变更留痕：可审计、可回滚（照抄 runtime-context 的做法：派生视图也要可重放）
  const entry: L3HistoryEntry = {
    at: new Date().toISOString(),
    scope: opts.role ? "role" : "team",
    ...(opts.role ? { role: opts.role } : {}),
    reason: opts.reason ?? "未说明",
    chars: text.length,
    ...(previous ? { previous } : {}),
  };
  ensureDir(dir);
  fs.appendFileSync(paths.l3History, JSON.stringify(entry) + "\n", "utf8");

  return { ok: true, chars: text.length };
}

/**
 * 组装要常驻的那一小块 L3。
 *
 * 顺序：团队画像 → 角色画像。两个都有才拼；都没有返回 undefined（不产生空壳段落）。
 * 合计超预算时**保留团队、截断角色**：团队画像决定"我是谁"，角色画像只是"这一趟我是谁"。
 */
export function buildL3Block(
  opts: { role?: string; dir?: string; maxChars?: number } = {},
): { text: string; chars: number; hasTeam: boolean; hasRole: boolean } | undefined {
  const dir = opts.dir ?? MEMORY_DIR;
  const budget = opts.maxChars ?? L3_MAX_CHARS;
  const team = readTeamL3(dir);
  const role = opts.role ? readRoleL3(opts.role, dir) : undefined;
  if (!team && !role) return undefined;

  const parts: string[] = [];
  if (team) parts.push(team);
  if (role) {
    const rest = budget - (team ? team.length + 2 : 0);
    const body = role.length > rest ? role.slice(0, Math.max(0, rest)) : role;
    if (body.trim()) parts.push(body);
  }
  const text = parts.join("\n\n").trim();
  if (!text) return undefined;
  return { text, chars: text.length, hasTeam: Boolean(team), hasRole: Boolean(role) };
}

/**
 * 读 L3 变更历史（scope 缺省 = 全部；limit 取最近 N 条）。
 * 坏行跳过；文件不存在返回空数组。
 */
export function readL3History(
  scope?: string,
  limit: number = 20,
  dir: string = MEMORY_DIR,
): L3HistoryEntry[] {
  const file = memoryPaths(dir).l3History;
  if (!fs.existsSync(file)) return [];
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
  const out: L3HistoryEntry[] = [];
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const entryScope = parsed.scope === "role" ? "role" : "team";
    if (scope && scope !== "team" && !(entryScope === "role" && parsed.role === scope)) continue;
    if (scope === "team" && entryScope !== "team") continue;
    out.push({
      at: typeof parsed.at === "string" ? parsed.at : "",
      scope: entryScope,
      ...(typeof parsed.role === "string" ? { role: parsed.role } : {}),
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
      chars: Number(parsed.chars) || 0,
      ...(typeof parsed.previous === "string" ? { previous: parsed.previous } : {}),
    });
  }
  return out.slice(-Math.max(1, Math.floor(limit)));
}

// ─────────────────────── L2：场景记忆 ───────────────────────

/** 从 L2 正文文件里剥出 Markdown 正文（跳过我们写的元信息头）。 */
function extractL2Body(text: string): string {
  const marker = text.indexOf("\n---\n");
  return marker === -1 ? text.trim() : text.slice(marker + 5).trim();
}

/** 有序去重合并字符串列表（保留每组第一次出现的顺序）。 */
function mergeStrings(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      const key = typeof item === "string" ? item : String(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** 合并溯源指针（按 session:start:end 去重）。 */
function mergeSourceRefs(...lists: ReadonlyArray<readonly SourceRef[] | undefined>): SourceRef[] {
  const out: SourceRef[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const ref of list) {
      const key = `${ref.session}:${ref.start}:${ref.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ session: ref.session, start: ref.start, end: ref.end });
      if (out.length >= SOURCE_REFS_MAX) return out;
    }
  }
  return out;
}

/** 渲染 L2 正文文件头（人可读 + 结构化索引在 L2-index.jsonl）。 */
function renderL2Header(input: {
  role: string;
  client: string;
  title: string;
  revision: number;
  updatedAt: string;
  tags: string[];
  keywords: string[];
  sourceL1Ids: string[];
}): string {
  const shownSources = input.sourceL1Ids.slice(0, 40);
  return [
    `# ${input.title}`,
    "",
    `- 角色：${input.role}`,
    `- 客户：${input.client}`,
    `- 版本：r${input.revision}`,
    `- 更新：${input.updatedAt}`,
    ...(input.keywords.length > 0 ? [`- 关键词：${input.keywords.join(" / ")}`] : []),
    ...(input.tags.length > 0 ? [`- 标签：${input.tags.join(" / ")}`] : []),
    ...(shownSources.length > 0
      ? [
          `- 来源 L1：${shownSources.join(", ")}${input.sourceL1Ids.length > shownSources.length ? ` …（共 ${input.sourceL1Ids.length} 条）` : ""}`,
        ]
      : []),
    "",
    "---",
    "",
  ].join("\n");
}

/**
 * 写 L2 场景记忆（新建或更新）。
 *
 * 更新的三条硬规则：
 * 1. **正文变了就升版本**：旧版本作为 `L2Revision` 快照留在 index.history，
 *    旧正文快照留在 `L2/.history/`（因此"上一版怎么写的"可追溯）；
 * 2. **sourceL1Ids 累计**：previous（含历史快照）+ 本次传入 做并集，只增不减；
 * 3. **冷场景写入即复活**：正文变化时清掉 retiredAt/validTo（这是新版本，重新参与召回）。
 *
 * 旧索引缺 revision/validFrom/history 时按默认值处理（revision=1）。
 */
export function writeL2(
  input: {
    role: string;
    client: string;
    title: string;
    summary: string;
    content: string;
    tags?: string[];
    /** 场景关键词（通常由 L1 关键词条目聚合而来） */
    keywords?: string[];
    sourceSeqs?: SourceRef[];
    /** 这篇 L2 汇总自哪些 L1 id（必须硬记录，方便 L2→L1→L0 追溯） */
    sourceL1Ids?: string[];
    promptVersion?: string;
  },
  dir: string = MEMORY_DIR,
): SceneMemoryMeta {
  const paths = memoryPaths(dir);
  const file = clientPath(paths.l2Dir, input.role, input.client);

  const id = `l2_${input.role}_${input.client}`;
  const previous = readL2Meta(input.role, input.client, dir);
  const previousBody = readFileIfExists(file);
  const title = input.title.trim();
  const body = input.content.trim();
  const updatedAt = new Date().toISOString();

  // 正文/标题都没变 = 一次元数据刷新（不升版本、不产生历史噪音）
  const sameBody = previousBody !== undefined && extractL2Body(previousBody) === body;
  const changed = Boolean(previous) && (!sameBody || previous.title !== title);

  // 来源累计：当前 → 历史快照（旧数据可能没并进当前）→ 本次传入
  const historicalSources = (previous?.history ?? []).flatMap((h) => h.sourceL1Ids);
  const sourceL1Ids = mergeStrings(previous?.sourceL1Ids, historicalSources, input.sourceL1Ids);
  const sourceSeqs = mergeSourceRefs(previous?.sourceSeqs, input.sourceSeqs);
  // 关键词累计：旧场景的关键词与本次传入做并集（关键词维度只增不减，和 sourceL1Ids 同一口径）
  const keywords = mergeStrings(previous?.keywords, input.keywords).slice(0, L1_KEYWORDS_MAX);

  const previousRevision = previous?.revision ?? 1;
  const revision = previous ? (changed ? previousRevision + 1 : previousRevision) : 1;

  const history: L2Revision[] = [...(previous?.history ?? [])];
  if (previous && changed) {
    // 旧正文快照：优先当前文件，其次（已归档的）归档正文
    const previousContent = previousBody ?? readFileIfExists(previous.archivedPath);
    let snapshotPath: string | undefined;
    if (previousContent !== undefined) {
      const snapshot = path.join(paths.l2HistoryDir, input.role, `${input.client}.r${previousRevision}.md`);
      try {
        writeFileAtomic(snapshot, previousContent);
        snapshotPath = snapshot;
      } catch {
        snapshotPath = undefined; // 快照失败不阻断主写入
      }
    }
    history.push({
      revision: previousRevision,
      title: previous.title,
      summary: previous.summary,
      tags: [...previous.tags],
      keywords: [...(previous.keywords ?? [])],
      updatedAt: previous.updatedAt,
      validFrom: previous.validFrom ?? previous.updatedAt,
      validTo: updatedAt,
      supersededBy: `${id}#${revision}`,
      sourceL1Ids: [...previous.sourceL1Ids],
      ...(previous.archivedPath ? { archivedPath: previous.archivedPath } : {}),
      ...(snapshotPath ? { snapshotPath } : {}),
    });
  }

  // 版本历史上界：只留最近 L2_HISTORY_MAX 版；被挤掉的旧正文快照顺手删掉
  if (history.length > L2_HISTORY_MAX) {
    const dropped = history.splice(0, history.length - L2_HISTORY_MAX);
    for (const old of dropped) {
      if (!old.snapshotPath) continue;
      try {
        fs.rmSync(old.snapshotPath, { force: true });
      } catch {
        /* 删不掉就留着：宁可多占一点磁盘，不影响正确性 */
      }
    }
  }

  const header = renderL2Header({
    role: input.role,
    client: input.client,
    title,
    revision,
    updatedAt,
    tags: input.tags ?? [],
    keywords,
    sourceL1Ids,
  });
  writeFileAtomic(file, header + body + "\n");

  const meta: SceneMemoryMeta = {
    id,
    layer: "l2",
    role: input.role,
    client: input.client,
    title,
    summary: (input.summary ?? "").trim().slice(0, 400),
    tags: input.tags ?? [],
    keywords,
    path: file,
    updatedAt,
    revision,
    validFrom: previous && !changed ? (previous.validFrom ?? previous.updatedAt ?? updatedAt) : updatedAt,
    sourceSeqs,
    sourceL1Ids,
    promptVersion: input.promptVersion ?? previous?.promptVersion ?? "manual",
    ...(history.length > 0 ? { history } : {}),
  };
  // 冷场景/归档只在"没有新版本"时保留；正文一变即视作重新激活
  if (previous && !changed) {
    if (previous.validTo) meta.validTo = previous.validTo;
    if (previous.retiredAt) meta.retiredAt = previous.retiredAt;
    if (previous.retiredReason) meta.retiredReason = previous.retiredReason;
    if (previous.archivedPath) meta.archivedPath = previous.archivedPath;
  }
  if (previous?.supersededBy && !changed) meta.supersededBy = previous.supersededBy;
  upsertL2Index(meta, dir);
  return meta;
}

/** L2 索引只记"标题+摘要"，不记正文 —— 正文按需读，避免索引本身变成上下文负担。 */
function readL2Index(dir: string): SceneMemoryMeta[] {
  const file = memoryPaths(dir).l2Index;
  if (!fs.existsSync(file)) return [];
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
  const out: SceneMemoryMeta[] = [];
  let index = 0;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      index++;
      continue; // 坏行跳过：索引可以重建，不该因为一行坏数据让整个记忆不可用
    }
    const meta = normalizeSceneMeta(parsed, `l2_legacy_${index}`);
    index++;
    if (meta) out.push(meta);
  }
  return out;
}

function upsertL2Index(meta: SceneMemoryMeta, dir: string): void {
  const all = readL2Index(dir).filter((m) => m.id !== meta.id);
  all.push(meta);
  writeFileAtomic(memoryPaths(dir).l2Index, all.map((m) => JSON.stringify(m)).join("\n") + "\n");
}

/** 按 id 读 L2 索引条目（含冷场景；旧数据缺字段已归一化）。 */
export function findL2Meta(id: string, dir: string = MEMORY_DIR): SceneMemoryMeta | undefined {
  if (!id) return undefined;
  return readL2Index(dir).find((m) => m.id === id);
}

/** 按 role+client 读 L2 索引条目（含冷场景）。 */
export function readL2Meta(role: string, client: string, dir: string = MEMORY_DIR): SceneMemoryMeta | undefined {
  if (!role || !client) return undefined;
  return findL2Meta(`l2_${role}_${client}`, dir);
}

export function readL2(role: string, client: string, dir: string = MEMORY_DIR): string | undefined {
  try {
    if (!ROLE_RE.test(role) || !CLIENT_RE.test(client)) return undefined;
    const active = clientPath(memoryPaths(dir).l2Dir, role, client);
    const activeBody = readFileIfExists(active);
    if (activeBody !== undefined) return activeBody;
    // 冷场景归档后正文不在热目录：索引里记了归档路径，显式读仍要能读到
    const meta = readL2Meta(role, client, dir);
    const archivedBody = readFileIfExists(meta?.archivedPath);
    return archivedBody;
  } catch {
    return undefined;
  }
}

/** 列出 L2 场景（默认不含冷场景；includeRetired 才连冷场景一起返回）。 */
export function listL2(opts: { role?: string; dir?: string; includeRetired?: boolean } = {}): SceneMemoryMeta[] {
  const dir = opts.dir ?? MEMORY_DIR;
  const all = readL2Index(dir);
  return (opts.includeRetired ? all : all.filter((m) => !m.retiredAt))
    .filter((m) => !opts.role || m.role === opts.role)
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

/** 按关键词在 L2 索引里召回（标题/摘要/标签/客户名）。默认不召回冷场景。 */
export function recallL2(
  query: string,
  opts: { role?: string; limit?: number; dir?: string; includeRetired?: boolean } = {},
): SceneMemoryMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const scored = listL2(opts).map((m) => {
    const hay = `${m.title} ${m.summary} ${(m.keywords ?? []).join(" ")} ${m.tags.join(" ")} ${m.client ?? ""}`.toLowerCase();
    let score = 0;
    for (const t of terms) if (hay.includes(t)) score += 1;
    return { m, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || (b.m.updatedAt || "").localeCompare(a.m.updatedAt || ""))
    .slice(0, opts.limit ?? 5)
    .map((s) => s.m);
}

export interface L2GovernanceResult {
  ok: boolean;
  meta?: SceneMemoryMeta;
  reason?: string;
}

/**
 * 退役一篇 L2（冷场景）：只打 retiredAt/validTo，正文与历史一律保留。
 * 幂等：已经退役的再调一次只是补 reason，不报错。找不到场景返回 ok:false（不 throw）。
 */
export function retireL2(
  role: string,
  client: string,
  opts: { dir?: string; reason?: string } = {},
): L2GovernanceResult {
  opts = opts ?? {};
  const dir = opts.dir ?? MEMORY_DIR;
  try {
    if (!ROLE_RE.test(role)) return { ok: false, reason: `角色名不合法："${role}"` };
    if (!CLIENT_RE.test(client)) return { ok: false, reason: `客户名不合法："${client}"` };
    const meta = readL2Meta(role, client, dir);
    if (!meta) return { ok: false, reason: "没有这篇场景记忆" };
    const now = new Date().toISOString();
    const next: SceneMemoryMeta = {
      ...meta,
      retiredAt: meta.retiredAt ?? now,
      validTo: meta.validTo ?? now,
    };
    const reason = opts.reason?.trim();
    if (reason) next.retiredReason = reason;
    upsertL2Index(next, dir);
    return { ok: true, meta: next };
  } catch (err) {
    return { ok: false, reason: errMsg(err) };
  }
}

/**
 * 归档一篇 L2（冷场景冷存储）：
 *   - 正文复制到 `L2-archive/<role>/<client>.md`（先复制，成功后才删热正文）；
 *   - 索引里的 current 版本标记 retiredAt/validTo/archivedPath，历史快照保留；
 *   - `readL2` 在热正文不存在时回落到归档正文（显式读仍然读得到）。
 * 任何一步失败都返回 ok:false，不抛；先写索引后删热文件，失败可安全重试。
 */
export function archiveL2(
  role: string,
  client: string,
  opts: { dir?: string; reason?: string } = {},
): L2GovernanceResult {
  opts = opts ?? {};
  const dir = opts.dir ?? MEMORY_DIR;
  const paths = memoryPaths(dir);
  try {
    if (!ROLE_RE.test(role)) return { ok: false, reason: `角色名不合法："${role}"` };
    if (!CLIENT_RE.test(client)) return { ok: false, reason: `客户名不合法："${client}"` };
    const meta = readL2Meta(role, client, dir);
    if (!meta) return { ok: false, reason: "没有这篇场景记忆" };
    const activeFile = clientPath(paths.l2Dir, role, client);
    const archiveFile = clientPath(paths.l2ArchiveDir, role, client);
    const now = new Date().toISOString();

    if (meta.archivedPath && fs.existsSync(meta.archivedPath) && !fs.existsSync(activeFile)) {
      // 幂等：已经归档过且正文已在冷存储
      if (meta.retiredAt) return { ok: true, meta };
    }

    const body = readFileIfExists(activeFile) ?? readFileIfExists(meta.archivedPath);
    if (body !== undefined) writeFileAtomic(archiveFile, body);

    const next: SceneMemoryMeta = {
      ...meta,
      retiredAt: meta.retiredAt ?? now,
      validTo: meta.validTo ?? now,
      ...(body !== undefined ? { archivedPath: archiveFile } : {}),
    };
    const reason = opts.reason?.trim();
    if (reason) next.retiredReason = reason;
    upsertL2Index(next, dir); // 先落索引：失败时热正文还在，重试安全
    if (body !== undefined && fs.existsSync(activeFile)) {
      try {
        fs.rmSync(activeFile, { force: true });
      } catch {
        /* 删不掉热文件不影响读（readL2 先读热文件，内容一致） */
      }
    }
    return { ok: true, meta: next };
  } catch (err) {
    return { ok: false, reason: errMsg(err) };
  }
}

// ─────────────────────── L1：原子记忆 ───────────────────────

function l1Id(): string {
  return `l1_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export interface L1Draft {
  text: string;
  /** 关键词条目 or 结论条目；缺省按结论处理 */
  kind?: "keyword" | "conclusion";
  keywords?: string[];
  note?: string;
  tags?: string[];
  role?: string;
  client?: string;
  sourceSeqs?: SourceRef[];
  promptVersion?: string;
}

/** 由 draft 造一条完整的 L1 记录（appendL1 与 supersedeL1 共用）。 */
function buildL1Entry(draft: L1Draft): AtomicMemory {
  const text = draft.text.trim();
  const label = text.length > L1_TEXT_MAX_CHARS ? text.slice(0, L1_TEXT_MAX_CHARS) : text;
  const normalizedKeywords = normalizeKeywords(draft.keywords);
  // 关键词条目至少要能被"关键词"检索到：没显式给 keywords 时用词本身。
  if (draft.kind === "keyword" && normalizedKeywords.length === 0) {
    normalizedKeywords.push(label.slice(0, 40));
  }
  return {
    id: l1Id(),
    layer: "l1",
    ...(draft.kind ? { kind: draft.kind } : {}),
    text: label,
    tags: draft.tags ?? [],
    keywords: normalizedKeywords,
    ...(draft.note?.trim() ? { note: draft.note.trim().slice(0, 120) } : {}),
    ...(draft.role ? { role: draft.role } : {}),
    ...(draft.client ? { client: draft.client } : {}),
    sourceSeqs: draft.sourceSeqs ?? [],
    promptVersion: draft.promptVersion ?? "manual",
    createdAt: new Date().toISOString(),
  };
}

/**
 * 落一条 L1。默认写进 **候选池**（L1-candidates.jsonl），
 * 只有 approved=true 才进正式库 —— 自动蒸馏出来的东西不该直接污染检索结果。
 */
export function appendL1(draft: L1Draft, opts: { approved?: boolean; dir?: string } = {}): AtomicMemory | undefined {
  const dir = opts.dir ?? MEMORY_DIR;
  if (!draft.text.trim()) return undefined;
  const entry = buildL1Entry(draft);
  const paths = memoryPaths(dir);
  ensureDir(dir);
  const file = opts.approved ? paths.l1 : paths.l1Candidates;
  fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

/** 读一个 JSONL 记忆文件：坏行跳过、缺字段补默认值、缺 id 用行号造占位 id。 */
function readAtomicFile(file: string): AtomicMemory[] {
  if (!fs.existsSync(file)) return [];
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
  const out: AtomicMemory[] = [];
  let index = 0;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      index++;
      continue; // 坏行跳过
    }
    const entry = normalizeAtomicMemory(parsed, `l1_legacy_${index}`);
    index++;
    if (entry) out.push(entry);
  }
  return out;
}

export function readL1(opts: { approved?: boolean; dir?: string } = {}): AtomicMemory[] {
  const dir = opts.dir ?? MEMORY_DIR;
  const file = opts.approved === false ? memoryPaths(dir).l1Candidates : memoryPaths(dir).l1;
  return readAtomicFile(file);
}

/** 判重用的归一化：去空白差异、忽略大小写。 */
function normalizeL1(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** 一条 L1 是否已失效（被替代或显式 invalidate）。 */
export function isL1Invalid(m: Pick<AtomicMemory, "invalidAt" | "supersededBy">): boolean {
  return Boolean(m.invalidAt) || Boolean(m.supersededBy);
}

/** 整体重写 L1 文件（追加文件想删/改条目时只能重写；记忆库小，简单优先）。原子落盘。 */
function rewriteL1(file: string, items: readonly AtomicMemory[], dir: string): void {
  void dir;
  const body = items.length > 0 ? items.map((m) => JSON.stringify(m)).join("\n") + "\n" : "";
  writeFileAtomic(file, body);
}

export interface PromoteResult {
  /** 这次真正进了正式库的条目 */
  promoted: AtomicMemory[];
  /** 因正式库已有同义条目而丢弃的候选 id */
  dropped: string[];
}

/**
 * 把候选池里的指定条目晋升进正式库。
 *
 * 两条判重规则（候选池是机器蒸馏出来的，天然会重复）：
 * 1. 正式库已有**未失效**的同义文本 → 不入库、候选删掉，避免同一句话越攒越多；
 * 2. 同一次晋升里出现同义文本 → 只保留第一条。
 *
 * 已失效的候选（被 supersede/invalidate 过）**留在候选池但不晋升**：它已经不是有效事实，
 * 晋升回来等于把被推翻的旧事实重新变成"现行事实"。
 * 不存在的 id 静默忽略：候选可能已经被别的路径处理掉了，报错没有意义。
 */
export function promoteL1(ids: readonly string[], dir: string = MEMORY_DIR): PromoteResult {
  if (ids.length === 0) return { promoted: [], dropped: [] };
  const paths = memoryPaths(dir);
  const approved = readL1({ dir });
  const seen = new Set(approved.filter((m) => !isL1Invalid(m)).map((m) => normalizeL1(m.text)));
  const wanted = new Set(ids);

  const candidates = readL1({ approved: false, dir });
  const keep: AtomicMemory[] = [];
  const promoted: AtomicMemory[] = [];
  const dropped: string[] = [];

  for (const cand of candidates) {
    if (!wanted.has(cand.id) || isL1Invalid(cand)) {
      keep.push(cand);
      continue;
    }
    const key = normalizeL1(cand.text);
    if (seen.has(key)) {
      dropped.push(cand.id);
      continue;
    }
    seen.add(key);
    promoted.push({ ...cand, layer: "l1" });
  }

  if (promoted.length === 0 && dropped.length === 0) return { promoted, dropped };
  rewriteL1(paths.l1, [...approved, ...promoted], dir);
  rewriteL1(paths.l1Candidates, keep, dir);
  return { promoted, dropped };
}

/** 一条候选要被"重复看到"多少次，才算稳定到可以自动转正。 */
export const L1_AUTO_PROMOTE_MIN_HITS = 2;

/**
 * 自动晋升：同一条事实在候选池里被独立蒸馏出 ≥N 次，就认为它稳定存在，转正。
 *
 * 为什么按"重复次数"而不是按"看起来重要"：重复是机器能判定的唯一可靠信号，
 * 而"重要"要靠人。一次性的归纳可能是蒸馏模型顺嘴编的，重复出现说明它总被提到。
 *
 * 转正时合并各次出现的 tags 与 sourceSeqs（溯源保留全部出处）。
 * 失效候选不参与重复计数，也不会被删除（留在池里等人工/GC）。
 */
export function autoPromoteL1(
  opts: { minOccurrences?: number; dir?: string } = {},
): PromoteResult {
  const dir = opts.dir ?? MEMORY_DIR;
  const minHits = Math.max(2, opts.minOccurrences ?? L1_AUTO_PROMOTE_MIN_HITS);
  const candidates = readL1({ approved: false, dir });
  if (candidates.length === 0) return { promoted: [], dropped: [] };

  const groups = new Map<string, AtomicMemory[]>();
  for (const cand of candidates) {
    if (isL1Invalid(cand)) continue;
    const key = normalizeL1(cand.text);
    const list = groups.get(key);
    if (list) list.push(cand);
    else groups.set(key, [cand]);
  }

  const approved = readL1({ dir });
  const seen = new Set(approved.filter((m) => !isL1Invalid(m)).map((m) => normalizeL1(m.text)));
  const promoteKeys = new Set<string>();
  const merged: AtomicMemory[] = [];

  for (const [key, list] of groups) {
    if (list.length < minHits) continue;
    if (seen.has(key)) continue; // 正式库已有，交给下一次 promote 清理
    promoteKeys.add(key);
    const newest = list[list.length - 1]!;
    const tags = [...new Set(list.flatMap((m) => m.tags))];
    const sourceSeqs = list.flatMap((m) => m.sourceSeqs).slice(0, 8);
    merged.push({ ...newest, tags, sourceSeqs });
  }

  if (merged.length === 0) return { promoted: [], dropped: [] };

  const keep: AtomicMemory[] = [];
  const dropped: string[] = [];
  for (const cand of candidates) {
    if (isL1Invalid(cand)) keep.push(cand);
    else if (promoteKeys.has(normalizeL1(cand.text))) dropped.push(cand.id);
    else keep.push(cand);
  }

  const paths = memoryPaths(dir);
  rewriteL1(paths.l1, [...approved, ...merged], dir);
  rewriteL1(paths.l1Candidates, keep, dir);
  return { promoted: merged, dropped };
}

/**
 * 检索 L1（词面匹配打分，够用且零依赖 —— 不引入 embedding）。
 * 被 L2 吸收过的条目降权：细节已经在场景记忆里了，不必反复浮上来。
 *
 * 失效条目（被新事实替代 / 显式 forget）**默认不返回**；显式 includeInvalid 时
 * 也重度降权（×0.15），保证它只在"查历史"时出现，不会盖过现行事实。
 *
 * 默认只搜**正式库**；`includeCandidates` 才连候选池一起搜（候选是自动蒸馏待审的，
 * 不默认进检索结果，避免未经人审的机器归纳污染判断）。
 */
export function searchL1(
  query: string,
  opts: {
    role?: string;
    client?: string;
    limit?: number;
    dir?: string;
    includeCandidates?: boolean;
    includeInvalid?: boolean;
  } = {},
): AtomicMemory[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const pool = opts.includeCandidates
    ? [...readL1({ dir: opts.dir }), ...readL1({ approved: false, dir: opts.dir })]
    : readL1({ dir: opts.dir });
  const scored = pool
    .filter((m) => opts.includeInvalid === true || !isL1Invalid(m))
    .filter((m) => !opts.role || !m.role || m.role === opts.role)
    .filter((m) => !opts.client || m.client === opts.client)
    .map((m) => {
      const hay = `${m.text} ${m.note ?? ""} ${(m.keywords ?? []).join(" ")} ${m.tags.join(" ")} ${m.client ?? ""}`.toLowerCase();
      let score = 0;
      for (const t of terms) if (hay.includes(t)) score += 1;
      if (m.absorbed) score *= 0.5;
      if (isL1Invalid(m)) score *= 0.15;
      return { m, score };
    });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || b.m.createdAt.localeCompare(a.m.createdAt))
    .slice(0, opts.limit ?? 10)
    .map((s) => s.m);
}

/** L2 的 L1 来源 id 列表（旧 L2 没有这个字段时返回空数组；冷场景也查得到）。 */
export function sourceL1IdsOf(id: string, dir: string = MEMORY_DIR): string[] | undefined {
  const meta = findL2Meta(id, dir);
  return meta?.sourceL1Ids;
}

/** 溯源：把一条记忆的出处展开成可读的 sessionId:seq 列表（含归档的 L1）。 */
export function traceMemory(id: string, dir: string = MEMORY_DIR): SourceRef[] | undefined {
  for (const m of readL1({ dir })) if (m.id === id) return m.sourceSeqs;
  for (const m of readL1({ approved: false, dir })) if (m.id === id) return m.sourceSeqs;
  for (const m of readL1Archive({ dir })) if (m.id === id) return m.sourceSeqs;
  const meta = findL2Meta(id, dir);
  if (meta) return meta.sourceSeqs;
  return undefined;
}

/** 按 id 找一条 L1（正式库 → 候选池 → 归档；找不到返回 undefined）。 */
export function findL1ById(id: string, dir: string = MEMORY_DIR): AtomicMemory | undefined {
  if (!id) return undefined;
  return (
    readL1({ dir }).find((m) => m.id === id) ??
    readL1({ approved: false, dir }).find((m) => m.id === id) ??
    readL1Archive({ dir }).find((m) => m.id === id)
  );
}

/** 按 id 批量找 L1（保持传入顺序；找不到的 id 跳过）。 */
export function readL1ByIds(ids: readonly string[], dir: string = MEMORY_DIR): AtomicMemory[] {
  if (ids.length === 0) return [];
  const pool = new Map<string, AtomicMemory>();
  for (const m of readL1({ dir })) pool.set(m.id, m);
  for (const m of readL1({ approved: false, dir })) if (!pool.has(m.id)) pool.set(m.id, m);
  for (const m of readL1Archive({ dir })) if (!pool.has(m.id)) pool.set(m.id, m);
  const out: AtomicMemory[] = [];
  for (const id of ids) {
    const m = pool.get(id);
    if (m) out.push(m);
  }
  return out;
}

// ─────────────────────── 标记 L2 已吸收的 L1 ───────────────────────

/**
 * 把某批 L1 标记为"已被 L2 吸收"（降权用）。
 * L1 文件是追加写的，所以这里是**重写一遍**：记忆库小、变更少，简单优先。
 */
export function markAbsorbed(ids: readonly string[], dir: string = MEMORY_DIR): number {
  if (ids.length === 0) return 0;
  const set = new Set(ids);
  const paths = memoryPaths(dir);
  const all = readL1({ dir });
  let changed = 0;
  for (const m of all) {
    if (set.has(m.id) && !m.absorbed) {
      m.absorbed = true;
      changed++;
    }
  }
  if (changed > 0) rewriteL1(paths.l1, all, dir);
  return changed;
}

// ─────────────────────── L1 治理：失效 / 对账 / 上界归档 ───────────────────────

export interface InvalidateL1Result {
  ok: boolean;
  /** 现在处于失效状态的 id（含本来就已失效的） */
  invalidated: string[];
  /** 两个池子里都没找到的 id */
  missing: string[];
  reason?: string;
}

interface MarkInvalidOutcome {
  found: string[];
  missing: string[];
}

/** 把 id 入参归一成集合：容忍数组/单个字符串/空值（工具层之外也会有人直接调 core）。 */
function toIdSet(ids: unknown): Set<string> {
  const list = Array.isArray(ids) ? ids : typeof ids === "string" ? [ids] : [];
  return new Set(list.map((x) => String(x).trim()).filter(Boolean));
}

/**
 * 把一批 L1 标记失效（正式库 + 候选池都查）。
 * 只改 `invalidAt/invalidReason/supersededBy`，条目正文原样保留 —— 不物理删除。
 */
function markL1Invalid(
  ids: ReadonlySet<string>,
  opts: { dir: string; reason: string; supersededBy?: string },
): MarkInvalidOutcome {
  const paths = memoryPaths(opts.dir);
  const now = new Date().toISOString();
  const found = new Set<string>();
  for (const target of [
    { file: paths.l1, approved: true },
    { file: paths.l1Candidates, approved: false },
  ]) {
    const items = readL1({ dir: opts.dir, approved: target.approved });
    let changed = false;
    for (const m of items) {
      if (!ids.has(m.id)) continue;
      found.add(m.id);
      if (isL1Invalid(m)) continue;
      m.invalidAt = now;
      m.invalidReason = opts.reason;
      if (opts.supersededBy) m.supersededBy = opts.supersededBy;
      changed = true;
    }
    if (changed) rewriteL1(target.file, items, opts.dir);
  }
  return { found: [...found], missing: [...ids].filter((id) => !found.has(id)) };
}

/** 把一批 L1 标记失效（不产生新事实、不物理删除）。永不 throw。 */
export function invalidateL1(
  ids: readonly string[],
  opts: { dir?: string; reason?: string } = {},
): InvalidateL1Result {
  opts = opts ?? {};
  const dir = opts.dir ?? MEMORY_DIR;
  const wanted = toIdSet(ids);
  if (wanted.size === 0) return { ok: true, invalidated: [], missing: [] };
  try {
    const result = markL1Invalid(wanted, { dir, reason: opts.reason?.trim() || "invalidated" });
    return { ok: true, invalidated: result.found, missing: result.missing };
  } catch (err) {
    return { ok: false, invalidated: [], missing: [...wanted], reason: errMsg(err) };
  }
}

export interface SupersedeL1Result {
  ok: boolean;
  /** 写进正式库（或复用的同义现行事实） */
  newFact?: AtomicMemory;
  /** 被标记为失效的旧条目 id */
  superseded: string[];
  /** 没找到的旧条目 id */
  missing: string[];
  reason?: string;
}

/** 复用现行事实时，把新的 tags/sourceSeqs 并进去（不重复造第二条同义事实）。 */
function mergeIntoActive(target: AtomicMemory, draft: L1Draft): boolean {
  let changed = false;
  const tags = mergeStrings(target.tags, draft.tags);
  if (tags.length !== target.tags.length) changed = true;
  const seqs = mergeSourceRefs(target.sourceSeqs, draft.sourceSeqs);
  if (seqs.length !== target.sourceSeqs.length) changed = true;
  target.tags = tags;
  target.sourceSeqs = seqs;
  const keywords = mergeStrings(target.keywords, draft.keywords).slice(0, L1_KEYWORDS_MAX);
  if (keywords.length !== (target.keywords ?? []).length) changed = true;
  target.keywords = keywords;
  if (!target.note && draft.note?.trim()) {
    target.note = draft.note.trim().slice(0, 120);
    changed = true;
  }
  if (!target.kind && draft.kind) {
    target.kind = draft.kind;
    changed = true;
  }
  if (!target.role && draft.role) {
    target.role = draft.role;
    changed = true;
  }
  if (!target.client && draft.client) {
    target.client = draft.client;
    changed = true;
  }
  return changed;
}

/**
 * L1 对账：**用一条新事实替代若干条旧事实**。
 *
 * 顺序刻意是"先写新、再标旧"：新事实写盘失败时旧事实仍然有效，不会出现
 * "旧的失效了、新的又没写上"的空档。
 *
 * 规则：
 * - 新事实默认进**正式库**（对账动作本身就是把现行事实更新掉；候选池不参与默认检索，
 *   拿候选当"现行事实"没有意义）；`approved=false` 可显式改成只进候选池；
 * - 正式库里已有同义**未失效**事实时直接复用那条（幂等，重试不会造重复）；
 * - 旧条目只打 `invalidAt/invalidReason/supersededBy`，正文保留；
 * - 一个旧 id 都找不到时**不写新事实**（多半是 id 给错了），返回 ok:false + missing。
 *
 * 永不 throw：文件不存在、坏行、IO 失败都变成返回值。
 */
export function supersedeL1(
  oldIds: readonly string[],
  draft: L1Draft,
  opts: { approved?: boolean; dir?: string; invalidReason?: string } = {},
): SupersedeL1Result {
  opts = opts ?? {};
  const dir = opts.dir ?? MEMORY_DIR;
  const text = (draft?.text ?? "").trim();
  const wanted = toIdSet(oldIds);
  if (!text) return { ok: false, superseded: [], missing: [...wanted], reason: "新事实内容为空" };

  try {
    const paths = memoryPaths(dir);
    const approvedItems = readL1({ dir });
    const candidateItems = readL1({ approved: false, dir });
    const knownIds = new Set([...approvedItems, ...candidateItems].map((m) => m.id));

    // 一个旧 id 都找不到：不写新事实，避免把笔误变成第二条重复记忆
    if (wanted.size > 0 && ![...wanted].some((id) => knownIds.has(id))) {
      return { ok: false, superseded: [], missing: [...wanted], reason: "没有找到要替代的旧事实（未写入新事实）" };
    }

    const key = normalizeL1(text);
    const existing = approvedItems.find((m) => !isL1Invalid(m) && normalizeL1(m.text) === key);
    let replacement: AtomicMemory;
    if (existing) {
      // 幂等：重试/重复写入同一句新事实时复用现有条目，只把新 tags/溯源并进去
      if (mergeIntoActive(existing, draft)) rewriteL1(paths.l1, approvedItems, dir);
      replacement = existing;
    } else {
      const approved = opts.approved !== false;
      replacement = buildL1Entry(draft);
      const file = approved ? paths.l1 : paths.l1Candidates;
      const base = approved ? approvedItems : candidateItems;
      rewriteL1(file, [...base, replacement], dir);
    }

    const targets = new Set([...wanted].filter((id) => id !== replacement.id));
    const marked =
      targets.size > 0
        ? markL1Invalid(targets, {
            dir,
            reason: opts.invalidReason?.trim() || "superseded",
            supersededBy: replacement.id,
          })
        : { found: [], missing: [] };

    return { ok: true, newFact: replacement, superseded: marked.found, missing: marked.missing };
  } catch (err) {
    return { ok: false, superseded: [], missing: [...wanted], reason: errMsg(err) };
  }
}

// ─────────────────────── L1 归档（热库上界） ───────────────────────

export interface L1ArchivePreview {
  /** 满足归档条件的条目（absorbed 且超过 TTL；includeInvalid 时含失效条目） */
  eligible: AtomicMemory[];
  /** 按月统计：{ "YYYY-MM": n } */
  byMonth: Record<string, number>;
  total: number;
  olderThanDays: number;
}

export interface ArchiveL1Options {
  /** TTL（天）。默认 L1_ARCHIVE_TTL_DAYS=30；0 = 全部 absorbed 都算超期 */
  olderThanDays?: number;
  dir?: string;
  /** 是否把"失效且超期"的条目一起归档（默认 false：失效条目留热库做审计） */
  includeInvalid?: boolean;
  /** 便于测试注入"现在" */
  now?: Date;
}

function normalizeArchiveDays(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : L1_ARCHIVE_TTL_DAYS;
  return Math.max(0, n);
}

/**
 * 一条 L1 是否可以归档（移出热库）：
 * - 必须 absorbed（细节已被 L2 吸收）或显式 includeInvalid 且已失效；
 * - createdAt 必须早于 cutoff；**createdAt 缺失的旧数据按"很久以前"处理**
 *   （否则历史遗留条目永远清不掉，热库上界形同虚设）。
 */
function isArchiveEligible(m: AtomicMemory, cutoffMs: number, includeInvalid: boolean): boolean {
  const relevant = m.absorbed === true || (includeInvalid && isL1Invalid(m));
  if (!relevant) return false;
  const created = Date.parse(m.createdAt);
  return !Number.isFinite(created) || created <= cutoffMs;
}

/** 归档月份：按 createdAt 的 UTC 月份；createdAt 坏掉时落到当前月。 */
function archiveMonth(m: AtomicMemory): string {
  const created = Date.parse(m.createdAt);
  const date = Number.isFinite(created) ? new Date(created) : new Date();
  return date.toISOString().slice(0, 7);
}

/** 预览：只读，不写盘。给 memory_gc / memory_archive(dryRun) 用。 */
export function previewArchiveL1(opts: ArchiveL1Options = {}): L1ArchivePreview {
  opts = opts ?? {};
  const dir = opts.dir ?? MEMORY_DIR;
  const days = normalizeArchiveDays(opts.olderThanDays);
  const nowMs = (opts.now ?? new Date()).getTime();
  const cutoff = nowMs - days * DAY_MS;
  const includeInvalid = opts.includeInvalid === true;
  let hot: AtomicMemory[] = [];
  try {
    hot = readL1({ dir });
  } catch {
    hot = [];
  }
  const eligible = hot.filter((m) => isArchiveEligible(m, cutoff, includeInvalid));
  const byMonth: Record<string, number> = {};
  for (const m of eligible) {
    const key = archiveMonth(m);
    byMonth[key] = (byMonth[key] ?? 0) + 1;
  }
  return { eligible, byMonth, total: eligible.length, olderThanDays: days };
}

/** 向归档文件追加记录：原子替换整文件，并跳过已在归档里的 id（重试不产生重复）。 */
function appendArchiveRecords(file: string, records: readonly AtomicMemory[]): number {
  const existingRaw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const existingIds = new Set<string>();
  for (const line of existingRaw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && typeof parsed.id === "string") existingIds.add(parsed.id);
    } catch {
      /* 归档文件里的坏行原样保留（下面按整文件重写时不会丢） */
    }
  }
  const fresh = records.filter((m) => !existingIds.has(m.id));
  if (fresh.length === 0) return 0;
  const prefix = existingRaw === "" || existingRaw.endsWith("\n") ? existingRaw : existingRaw + "\n";
  writeFileAtomic(file, prefix + fresh.map((m) => JSON.stringify(m)).join("\n") + "\n");
  return fresh.length;
}

export interface ArchiveL1Result {
  ok: boolean;
  archived: AtomicMemory[];
  files: string[];
  /** 归档后热库剩余条数 */
  hotCount: number;
  /** 候选池条数（归档从不改候选池，回传用于自证） */
  candidatesCount: number;
  reason?: string;
}

/**
 * L1 上界：把 absorbed 且超过 TTL 的条目移出热库，落到 `L1-archive-YYYY-MM.jsonl`。
 *
 * 语义：
 * - **不物理删除**：归档记录保留 id/sourceSeqs/正文，追加 `archivedAt`；`traceMemory` 仍可溯源；
 * - **只动正式库**：候选池（蒸馏待审队列）一个字节都不改；
 * - 先写归档、再从热库移除；归档文件按 id 去重，重试不会产生重复；
 * - 原子落盘（tmp+rename），坏行/文件不存在不崩。
 */
export function archiveL1(opts: ArchiveL1Options = {}): ArchiveL1Result {
  opts = opts ?? {};
  const dir = opts.dir ?? MEMORY_DIR;
  try {
    const preview = previewArchiveL1(opts);
    const hot = readL1({ dir });
    const candidates = readL1({ approved: false, dir });
    if (preview.eligible.length === 0) {
      return { ok: true, archived: [], files: [], hotCount: hot.length, candidatesCount: candidates.length };
    }

    const archivedAt = new Date().toISOString();
    const byMonth = new Map<string, AtomicMemory[]>();
    for (const m of preview.eligible) {
      const record: AtomicMemory = { ...m, archivedAt };
      const key = archiveMonth(m);
      const list = byMonth.get(key);
      if (list) list.push(record);
      else byMonth.set(key, [record]);
    }

    const files: string[] = [];
    for (const [month, records] of byMonth) {
      const file = l1ArchiveFile(month, dir);
      appendArchiveRecords(file, records);
      files.push(file);
    }

    const eligibleIds = new Set(preview.eligible.map((m) => m.id));
    const remaining = hot.filter((m) => !eligibleIds.has(m.id));
    rewriteL1(memoryPaths(dir).l1, remaining, dir);

    return {
      ok: true,
      archived: preview.eligible,
      files,
      hotCount: remaining.length,
      candidatesCount: candidates.length,
    };
  } catch (err) {
    return { ok: false, archived: [], files: [], hotCount: 0, candidatesCount: 0, reason: errMsg(err) };
  }
}

/** 读 L1 归档（month 缺省 = 全部月；文件不存在/坏行不崩）。 */
export function readL1Archive(opts: { dir?: string; month?: string } = {}): AtomicMemory[] {
  opts = opts ?? {};
  const dir = opts.dir ?? MEMORY_DIR;
  let files: string[];
  if (opts.month !== undefined) {
    if (!/^\d{4}-\d{2}$/.test(opts.month)) return [];
    files = [l1ArchiveFile(opts.month, dir)];
  } else {
    files = listL1ArchiveFiles(dir);
  }
  const out: AtomicMemory[] = [];
  for (const file of files) out.push(...readAtomicFile(file));
  return out;
}

// ─────────────────────── 概况 ───────────────────────

/** 记忆库概况（给 memory_status / memory_gc 工具用，也方便自检）。 */
export function memoryStatus(dir: string = MEMORY_DIR) {
  const paths = memoryPaths(dir);
  const l1 = readL1({ dir });
  const candidates = readL1({ approved: false, dir });
  const l2 = listL2({ dir, includeRetired: true });
  let archived = 0;
  let archiveFiles = 0;
  try {
    archived = readL1Archive({ dir }).length;
    archiveFiles = listL1ArchiveFiles(dir).length;
  } catch {
    archived = 0;
    archiveFiles = 0;
  }
  return {
    dir,
    exists: fs.existsSync(dir),
    teamL3Chars: readTeamL3(dir)?.length ?? 0,
    roleL3: fs.existsSync(paths.roleL3Dir)
      ? fs
          .readdirSync(paths.roleL3Dir)
          .filter((f) => f.endsWith(".md"))
          .map((f) => f.slice(0, -3))
      : [],
    /** L2 索引总篇数（含冷场景；检索默认不含） */
    l2Count: l2.length,
    /** 冷场景篇数 */
    l2Retired: l2.filter((m) => Boolean(m.retiredAt)).length,
    /** L1 正式库总条数（含失效条目；检索默认排除失效） */
    l1Count: l1.length,
    /** 现行（未失效）L1 条数 */
    l1Active: l1.filter((m) => !isL1Invalid(m)).length,
    /** 现行关键词条目 / 结论条目 */
    l1Keywords: l1.filter((m) => !isL1Invalid(m) && m.kind === "keyword").length,
    l1Conclusions: l1.filter((m) => !isL1Invalid(m) && m.kind !== "keyword").length,
    /** 已失效 L1 条数（被替代/显式 forget，仍保留可溯源） */
    l1Invalid: l1.filter((m) => isL1Invalid(m)).length,
    /** 已归档 L1 条数（不在热库里） */
    l1Archived: archived,
    /** 归档文件数 */
    l1ArchiveFiles: archiveFiles,
    /** 待审候选条数 */
    l1Candidates: candidates.length,
  };
}
