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
/** 角色名规则：小写字母数字与连字符（会拼进路径，必须挡住 ../）。 */
const ROLE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** 客户名规则：同上，额外允许下划线（客户名常用）。 */
const CLIENT_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5_-]{0,63}$/;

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
  text: string;
  tags: string[];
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
  path: string;
  updatedAt: string;
  sourceSeqs: SourceRef[];
  promptVersion: string;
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
    l2Index: path.join(dir, "L2-index.jsonl"),
    l1: path.join(dir, "L1.jsonl"),
    /** 待审的 L1 候选（自动蒸馏产物先落这里，人工确认后才进 L1.jsonl） */
    l1Candidates: path.join(dir, "L1-candidates.jsonl"),
  } as const;
}

function ensureDir(p: string): void {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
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

// ─────────────────────── L2：场景记忆 ───────────────────────

export function writeL2(
  input: {
    role: string;
    client: string;
    title: string;
    summary: string;
    content: string;
    tags?: string[];
    sourceSeqs?: SourceRef[];
    promptVersion?: string;
  },
  dir: string = MEMORY_DIR,
): SceneMemoryMeta {
  const paths = memoryPaths(dir);
  const file = clientPath(paths.l2Dir, input.role, input.client);
  ensureDir(path.dirname(file));

  const header = [
    `# ${input.title}`,
    "",
    `- 角色：${input.role}`,
    `- 客户：${input.client}`,
    `- 更新：${new Date().toISOString()}`,
    ...(input.tags && input.tags.length > 0 ? [`- 标签：${input.tags.join(" / ")}`] : []),
    "",
    "---",
    "",
  ].join("\n");
  fs.writeFileSync(file, header + input.content.trim() + "\n", "utf8");

  const meta: SceneMemoryMeta = {
    id: `l2_${input.role}_${input.client}`,
    layer: "l2",
    role: input.role,
    client: input.client,
    title: input.title,
    summary: input.summary.slice(0, 400),
    tags: input.tags ?? [],
    path: file,
    updatedAt: new Date().toISOString(),
    sourceSeqs: input.sourceSeqs ?? [],
    promptVersion: input.promptVersion ?? "manual",
  };
  upsertL2Index(meta, dir);
  return meta;
}

/** L2 索引只记"标题+摘要"，不记正文 —— 正文按需读，避免索引本身变成上下文负担。 */
function readL2Index(dir: string): SceneMemoryMeta[] {
  const file = memoryPaths(dir).l2Index;
  if (!fs.existsSync(file)) return [];
  const out: SceneMemoryMeta[] = [];
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      out.push(JSON.parse(raw) as SceneMemoryMeta);
    } catch {
      /* 坏行跳过：索引可以重建，不该因为一行坏数据让整个记忆不可用 */
    }
  }
  return out;
}

function upsertL2Index(meta: SceneMemoryMeta, dir: string): void {
  const all = readL2Index(dir).filter((m) => m.id !== meta.id);
  all.push(meta);
  const file = memoryPaths(dir).l2Index;
  ensureDir(dir);
  fs.writeFileSync(file, all.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
}

export function readL2(role: string, client: string, dir: string = MEMORY_DIR): string | undefined {
  if (!CLIENT_RE.test(client)) return undefined;
  const file = clientPath(memoryPaths(dir).l2Dir, role, client);
  if (!fs.existsSync(file)) return undefined;
  return fs.readFileSync(file, "utf8");
}

export function listL2(opts: { role?: string; dir?: string } = {}): SceneMemoryMeta[] {
  const dir = opts.dir ?? MEMORY_DIR;
  const all = readL2Index(dir);
  return (opts.role ? all.filter((m) => m.role === opts.role) : all).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
}

/** 按关键词在 L2 索引里召回（标题/摘要/标签/客户名）。命中才返回，正文让调用方再读。 */
export function recallL2(
  query: string,
  opts: { role?: string; limit?: number; dir?: string } = {},
): SceneMemoryMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const scored = listL2(opts).map((m) => {
    const hay = `${m.title} ${m.summary} ${m.tags.join(" ")} ${m.client ?? ""}`.toLowerCase();
    let score = 0;
    for (const t of terms) if (hay.includes(t)) score += 1;
    return { m, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || b.m.updatedAt.localeCompare(a.m.updatedAt))
    .slice(0, opts.limit ?? 5)
    .map((s) => s.m);
}

// ─────────────────────── L1：原子记忆 ───────────────────────

function l1Id(): string {
  return `l1_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export interface L1Draft {
  text: string;
  tags?: string[];
  role?: string;
  client?: string;
  sourceSeqs?: SourceRef[];
  promptVersion?: string;
}

/**
 * 落一条 L1。默认写进 **候选池**（L1-candidates.jsonl），
 * 只有 approved=true 才进正式库 —— 自动蒸馏出来的东西不该直接污染检索结果。
 */
export function appendL1(draft: L1Draft, opts: { approved?: boolean; dir?: string } = {}): AtomicMemory | undefined {
  const dir = opts.dir ?? MEMORY_DIR;
  const text = draft.text.trim();
  if (!text) return undefined;
  const entry: AtomicMemory = {
    id: l1Id(),
    layer: "l1",
    text: text.length > L1_TEXT_MAX_CHARS ? text.slice(0, L1_TEXT_MAX_CHARS) : text,
    tags: draft.tags ?? [],
    ...(draft.role ? { role: draft.role } : {}),
    ...(draft.client ? { client: draft.client } : {}),
    sourceSeqs: draft.sourceSeqs ?? [],
    promptVersion: draft.promptVersion ?? "manual",
    createdAt: new Date().toISOString(),
  };
  const paths = memoryPaths(dir);
  ensureDir(dir);
  const file = opts.approved ? paths.l1 : paths.l1Candidates;
  fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

export function readL1(opts: { approved?: boolean; dir?: string } = {}): AtomicMemory[] {
  const dir = opts.dir ?? MEMORY_DIR;
  const file = opts.approved === false ? memoryPaths(dir).l1Candidates : memoryPaths(dir).l1;
  if (!fs.existsSync(file)) return [];
  const out: AtomicMemory[] = [];
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      out.push(JSON.parse(raw) as AtomicMemory);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/**
 * 检索 L1（词面匹配打分，够用且零依赖 —— 不引入 embedding）。
 * 被 L2 吸收过的条目降权：细节已经在场景记忆里了，不必反复浮上来。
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
  } = {},
): AtomicMemory[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const pool = opts.includeCandidates
    ? [...readL1({ dir: opts.dir }), ...readL1({ approved: false, dir: opts.dir })]
    : readL1({ dir: opts.dir });
  const scored = pool
    .filter((m) => !opts.role || !m.role || m.role === opts.role)
    .filter((m) => !opts.client || m.client === opts.client)
    .map((m) => {
      const hay = `${m.text} ${m.tags.join(" ")} ${m.client ?? ""}`.toLowerCase();
      let score = 0;
      for (const t of terms) if (hay.includes(t)) score += 1;
      if (m.absorbed) score *= 0.5;
      return { m, score };
    });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || b.m.createdAt.localeCompare(a.m.createdAt))
    .slice(0, opts.limit ?? 10)
    .map((s) => s.m);
}

/** 溯源：把一条记忆的出处展开成可读的 sessionId:seq 列表。 */
export function traceMemory(id: string, dir: string = MEMORY_DIR): SourceRef[] | undefined {
  for (const m of readL1({ dir })) if (m.id === id) return m.sourceSeqs;
  for (const m of readL1({ approved: false, dir })) if (m.id === id) return m.sourceSeqs;
  for (const m of listL2({ dir })) if (m.id === id) return m.sourceSeqs;
  return undefined;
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
  if (changed > 0) {
    ensureDir(dir);
    fs.writeFileSync(paths.l1, all.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
  }
  return changed;
}

/** 记忆库概况（给 memory_status 工具用，也方便自检）。 */
export function memoryStatus(dir: string = MEMORY_DIR) {
  const paths = memoryPaths(dir);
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
    l2Count: listL2({ dir }).length,
    l1Count: readL1({ dir }).length,
    l1Candidates: readL1({ approved: false, dir }).length,
  };
}
