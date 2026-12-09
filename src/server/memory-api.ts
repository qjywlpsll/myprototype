/**
 * 记忆看板的服务端数据层（纯函数式，便于测试；不碰 HTTP）。
 *
 * 数据源：
 *   L0 = sessions/ 下的事件日志（只读，按 {session,start,end} 回看）
 *   L1 = memory/L1.jsonl / L1-candidates.jsonl / L1-archive-*.jsonl
 *   L2 = memory/L2-index.jsonl + memory/L2/<role>/<client>.md
 *   L3 = memory/L3-team.md / L3-role/<role>.md + L3-history.jsonl
 *   craft = memory/craft.jsonl
 *
 * 级联：L2.sourceL1Ids → L1.id → L1.sourceSeqs → L0 原文。
 * 旧 L2 没有 sourceL1Ids 时按 role+client 回退关联，并明确标记 `cascade: "client-fallback"`。
 */

import {
  L3_MAX_CHARS,
  MEMORY_DIR,
  findL1ById,
  findL2Meta,
  isL1Invalid,
  listL2,
  memoryStatus,
  readL1,
  readL1ByIds,
  readL2,
  readL3History,
  readRoleL3,
  readTeamL3,
  writeL3,
  type AtomicMemory,
  type SceneMemoryMeta,
} from "../core/memory.ts";
import {
  readCraft,
  searchCraft,
  writeCraft,
  type CraftEntry,
  type CraftWriteInput,
  type CraftWriteResult,
} from "../core/craft.ts";
import { readEventLines, sessionLogPaths } from "../core/session-storage.ts";
import { semanticText } from "../core/session-query.ts";
import { SESSIONS_DIR } from "../core/paths.ts";

const SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const L0_MAX_LINES = 80;
const L0_MAX_CHARS = 24_000;

export interface MemoryEmployeeView {
  id: string;
  name: string;
  role?: string;
  roleLabel?: string;
  status?: string;
  sessionId?: string;
  currentTask?: string;
  reportTo?: string;
  lastActiveAt?: string;
}

export interface MemoryApiOptions {
  memoryDir?: string;
  sessionsDir?: string;
  /** 员工列表（通常传 staffRuntime.list()；没启用 staff 时传注册表员工） */
  employees?: () => MemoryEmployeeView[];
}

export interface L1View {
  id: string;
  layer: "l1";
  kind: "keyword" | "conclusion";
  text: string;
  note?: string;
  keywords: string[];
  tags: string[];
  role?: string;
  client?: string;
  absorbed: boolean;
  invalid: boolean;
  candidate: boolean;
  createdAt: string;
  sourceSeqs: Array<{ session: string; start: number; end: number }>;
}

export interface L0Line {
  seq: number;
  type: string;
  text: string;
}

export interface L0Span {
  session: string;
  start: number;
  end: number;
  lines: L0Line[];
  totalEvents: number;
  truncated: boolean;
  missing?: boolean;
}

function normalizeScope(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value || value === "team" || value === "main" || value === "jarvis") return "team";
  return SCOPE_RE.test(value) ? value : "team";
}

function isTeamScope(scope: string): boolean {
  return scope === "team";
}

function roleOf(m: Pick<AtomicMemory, "role">, scope: string): boolean {
  if (isTeamScope(scope)) return !m.role || m.role === "team";
  return m.role === scope;
}

function kindOf(m: AtomicMemory): "keyword" | "conclusion" {
  return m.kind === "keyword" ? "keyword" : "conclusion";
}

function l1View(m: AtomicMemory, candidate: boolean): L1View {
  return {
    id: m.id,
    layer: "l1",
    kind: kindOf(m),
    text: m.text,
    ...(m.note ? { note: m.note } : {}),
    keywords: m.keywords ?? [],
    tags: m.tags ?? [],
    ...(m.role ? { role: m.role } : {}),
    ...(m.client ? { client: m.client } : {}),
    absorbed: Boolean(m.absorbed),
    invalid: isL1Invalid(m),
    candidate,
    createdAt: m.createdAt ?? "",
    sourceSeqs: (m.sourceSeqs ?? []).map((ref) => ({ session: ref.session, start: ref.start, end: ref.end })),
  };
}

function sceneSummary(meta: SceneMemoryMeta) {
  return {
    id: meta.id,
    role: meta.role ?? "team",
    client: meta.client ?? "",
    title: meta.title,
    summary: meta.summary,
    tags: meta.tags ?? [],
    keywords: meta.keywords ?? [],
    revision: meta.revision ?? 1,
    updatedAt: meta.updatedAt,
    retiredAt: meta.retiredAt ?? null,
    sourceL1Count: (meta.sourceL1Ids ?? []).length,
  };
}

function readL0Span(
  ref: { session: string; start: number; end: number },
  sessionsDir: string,
): L0Span {
  const session = String(ref.session ?? "");
  const start = Math.max(0, Math.floor(Number(ref.start) || 0));
  const end = Math.max(start, Math.floor(Number(ref.end) || start));
  if (!SESSION_ID_RE.test(session)) {
    return { session, start, end, lines: [], totalEvents: 0, truncated: false, missing: true };
  }
  const files = sessionLogPaths(session, sessionsDir);
  if (files.length === 0) {
    return { session, start, end, lines: [], totalEvents: 0, truncated: false, missing: true };
  }
  const events: Array<{ seq: number; type: string; data?: Record<string, unknown> }> = [];
  for (const file of files) {
    for (const event of readEventLines(file) as unknown as Array<{
      seq: number;
      type: string;
      data?: Record<string, unknown>;
    }>) {
      if (Number(event.seq) >= start && Number(event.seq) <= end) events.push(event);
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  const lines: L0Line[] = [];
  let chars = 0;
  let truncated = false;
  for (const event of events) {
    if (lines.length >= L0_MAX_LINES || chars >= L0_MAX_CHARS) {
      truncated = true;
      break;
    }
    if (
      event.type !== "user/message" &&
      event.type !== "assistant/message" &&
      event.type !== "developer/message" &&
      event.type !== "tool/result" &&
      event.type !== "segment/handoff"
    ) {
      continue;
    }
    const raw = semanticText(event).trim();
    if (!raw) continue;
    const remaining = L0_MAX_CHARS - chars;
    const text = raw.length > Math.min(800, remaining) ? `${raw.slice(0, Math.min(800, remaining))}…` : raw;
    chars += text.length;
    lines.push({
      seq: event.seq,
      type: event.type === "tool/result" ? `tool/result ${String(event.data?.name ?? "")}`.trim() : event.type,
      text,
    });
  }
  return { session, start, end, lines, totalEvents: events.length, truncated };
}

export function createMemoryApi(options: MemoryApiOptions = {}) {
  const memoryDir = options.memoryDir ?? MEMORY_DIR;
  const sessionsDir = options.sessionsDir ?? SESSIONS_DIR;

  function employees(): MemoryEmployeeView[] {
    try {
      return options.employees?.() ?? [];
    } catch {
      return [];
    }
  }

  function scopeData(scopeRaw: unknown) {
    const scope = normalizeScope(scopeRaw);
    const approved = readL1({ dir: memoryDir });
    const candidates = readL1({ approved: false, dir: memoryDir });
    const allScenes = listL2({ dir: memoryDir, includeRetired: true });
    const scenes = allScenes.filter((meta) => (meta.role ?? "team") === scope);
    const scopedApproved = approved.filter((m) => roleOf(m, scope));
    const scopedCandidates = candidates.filter((m) => roleOf(m, scope));
    const active = scopedApproved.filter((m) => !isL1Invalid(m));
    const status = memoryStatus(memoryDir);
    const l3Text = (isTeamScope(scope) ? readTeamL3(memoryDir) : readRoleL3(scope, memoryDir)) ?? "";
    const history = readL3History(isTeamScope(scope) ? "team" : scope, 10, memoryDir).reverse();
    const roles = [...new Set([
      "team",
      ...allScenes.map((meta) => meta.role ?? "team"),
      ...status.roleL3,
      ...employees().map((employee) => employee.id),
    ])].filter((role) => SCOPE_RE.test(role) || role === "team").sort();
    const employeeViews = employees().map((employee) => {
      const empApproved = approved.filter((m) => m.role === employee.id);
      const empCandidates = candidates.filter((m) => m.role === employee.id);
      const empScenes = allScenes.filter((meta) => (meta.role ?? "team") === employee.id);
      const empL3 = readRoleL3(employee.id, memoryDir) ?? "";
      return {
        ...employee,
        memory: {
          role: employee.id,
          l3Chars: empL3.trim().length,
          l3Text: empL3,
          scenes: empScenes.length,
          facts: empApproved.length,
          activeFacts: empApproved.filter((m) => !isL1Invalid(m)).length,
          candidates: empCandidates.length,
          keywords: empApproved.filter((m) => !isL1Invalid(m) && kindOf(m) === "keyword").length,
          conclusions: empApproved.filter((m) => !isL1Invalid(m) && kindOf(m) === "conclusion").length,
        },
      };
    });
    return {
      scope,
      approved,
      candidates,
      scenes,
      allScenes,
      active,
      scopedApproved,
      scopedCandidates,
      status,
      l3Text,
      history,
      roles,
      employeeViews,
    };
  }

  function state(scopeRaw?: unknown) {
    const data = scopeData(scopeRaw);
    const employee = data.employeeViews.find((item) => item.id === data.scope);
    return {
      build: "memory-board-v1",
      dir: memoryDir,
      scope: data.scope,
      scopeLabel: isTeamScope(data.scope)
        ? "甲维斯（团队）"
        : employee
          ? `员工 · ${employee.name}`
          : data.scope,
      l3: {
        text: data.l3Text,
        chars: data.l3Text.trim().length,
        maxChars: L3_MAX_CHARS,
        history: data.history.map((entry) => ({
          at: entry.at,
          scope: entry.scope,
          ...(entry.role ? { role: entry.role } : {}),
          reason: entry.reason,
          chars: entry.chars,
        })),
      },
      scenes: data.scenes
        .slice()
        .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
        .map(sceneSummary),
      l1: {
        approved: data.scopedApproved.length,
        active: data.active.length,
        invalid: data.scopedApproved.length - data.active.length,
        candidates: data.scopedCandidates.length,
        keywords: data.active.filter((m) => kindOf(m) === "keyword").length,
        conclusions: data.active.filter((m) => kindOf(m) === "conclusion").length,
      },
      roles: data.roles,
      employees: data.employeeViews,
      craft: { count: (() => { try { return readCraft(memoryDir).length; } catch { return 0; } })() },
      limits: { l3MaxChars: L3_MAX_CHARS },
    };
  }

  function scene(idRaw: string) {
    const id = String(idRaw ?? "").trim();
    if (!id) throw new Error("缺少 id");
    const meta = findL2Meta(id, memoryDir);
    if (!meta) throw new Error(`没有 id 为 ${id} 的 L2 场景`);
    const body = readL2(meta.role ?? "team", meta.client ?? "", memoryDir) ?? "";
    const ids = meta.sourceL1Ids ?? [];
    let cascade: "id" | "client-fallback" = "id";
    let l1 = readL1ByIds(ids, memoryDir).map((m) => l1View(m, false));
    if (l1.length === 0 && ids.length === 0) {
      // 旧 L2（手工恢复/早期合成）没有 sourceL1Ids：按 role+client 关联，明确标注非 id 级联。
      cascade = "client-fallback";
      const scope = meta.role ?? "team";
      const approved = readL1({ dir: memoryDir }).filter(
        (m) => roleOf(m, scope) && m.client === meta.client,
      );
      l1 = approved.map((m) => l1View(m, false));
    }
    return {
      meta: sceneSummary(meta),
      content: body,
      cascade,
      l1,
    };
  }

  function facts(input: {
    q?: string;
    scope?: string;
    kind?: string;
    status?: string;
    limit?: number;
  } = {}) {
    const scope = normalizeScope(input.scope);
    const kind = input.kind === "keyword" || input.kind === "conclusion" ? input.kind : undefined;
    const status = input.status ?? "all";
    const limit = Math.max(1, Math.min(200, Math.floor(Number(input.limit) || 50)));
    const approved = readL1({ dir: memoryDir }).filter((m) => roleOf(m, scope));
    const candidates = readL1({ approved: false, dir: memoryDir }).filter((m) => roleOf(m, scope));
    const invalid = [...approved, ...candidates].filter((m) => isL1Invalid(m));
    const activeApproved = approved.filter((m) => !isL1Invalid(m));
    const activeCandidates = candidates.filter((m) => !isL1Invalid(m));

    let pool: Array<{ m: AtomicMemory; candidate: boolean }>;
    if (status === "candidate") pool = activeCandidates.map((m) => ({ m, candidate: true }));
    else if (status === "invalid") pool = invalid.map((m) => ({ m, candidate: !approved.includes(m) }));
    else if (status === "absorbed") pool = activeApproved.filter((m) => m.absorbed).map((m) => ({ m, candidate: false }));
    else if (status === "active") pool = activeApproved.map((m) => ({ m, candidate: false }));
    else pool = [...activeApproved.map((m) => ({ m, candidate: false })), ...activeCandidates.map((m) => ({ m, candidate: true }))];

    if (kind) pool = pool.filter((item) => kindOf(item.m) === kind);
    const q = String(input.q ?? "").trim().toLowerCase();
    let picked: Array<{ m: AtomicMemory; candidate: boolean }>;
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      picked = pool
        .map((item) => {
          const hay = `${item.m.text} ${item.m.note ?? ""} ${(item.m.keywords ?? []).join(" ")} ${(item.m.tags ?? []).join(" ")} ${item.m.client ?? ""}`.toLowerCase();
          let score = 0;
          for (const term of terms) if (hay.includes(term)) score += 1;
          return { ...item, score };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || (b.m.createdAt || "").localeCompare(a.m.createdAt || ""))
        .slice(0, limit);
    } else {
      picked = pool
        .slice()
        .sort((a, b) => (b.m.createdAt || "").localeCompare(a.m.createdAt || ""))
        .slice(0, limit);
    }

    return {
      query: input.q ?? "",
      scope,
      items: picked.map((item) => l1View(item.m, item.candidate)),
      counts: {
        approved: approved.length,
        active: activeApproved.length,
        invalid: invalid.length,
        candidates: activeCandidates.length,
        keywords: activeApproved.filter((m) => kindOf(m) === "keyword").length,
        conclusions: activeApproved.filter((m) => kindOf(m) === "conclusion").length,
      },
      total: pool.length,
    };
  }

  function trace(idRaw: string) {
    const id = String(idRaw ?? "").trim();
    if (!id) throw new Error("缺少 id");
    if (id.startsWith("l2_")) {
      const meta = findL2Meta(id, memoryDir);
      if (!meta) throw new Error(`没有 id 为 ${id} 的 L2 场景`);
      const ids = meta.sourceL1Ids ?? [];
      const byId = readL1ByIds(ids, memoryDir);
      const cascade: "id" | "client-fallback" = ids.length > 0 ? "id" : "client-fallback";
      const fallback =
        ids.length === 0
          ? readL1({ dir: memoryDir }).filter((m) => roleOf(m, meta.role ?? "team") && m.client === meta.client)
          : [];
      const l1 = [...byId, ...fallback];
      const refs = [
        ...(meta.sourceSeqs ?? []),
        ...l1.flatMap((m) => m.sourceSeqs ?? []),
      ];
      return {
        id,
        layer: "l2" as const,
        cascade,
        refs,
        l1: l1.map((m) => l1View(m, false)),
        l0: refs.slice(0, 3).map((ref) => readL0Span(ref, sessionsDir)),
      };
    }
    const l1 = findL1ById(id, memoryDir);
    if (!l1) throw new Error(`没有 id 为 ${id} 的记忆`);
    const refs = l1.sourceSeqs ?? [];
    return {
      id,
      layer: "l1" as const,
      cascade: "id" as const,
      refs,
      l1: [l1View(l1, false)],
      l0: refs.slice(0, 3).map((ref) => readL0Span(ref, sessionsDir)),
    };
  }

  function saveL3(input: { scope?: string; content?: string; reason?: string }) {
    const scope = normalizeScope(input.scope);
    const content = String(input.content ?? "").trim();
    const result = writeL3(content, {
      dir: memoryDir,
      ...(isTeamScope(scope) ? {} : { role: scope }),
      ...(input.reason ? { reason: String(input.reason) } : {}),
    });
    return { ...result, scope };
  }

  function craftList(input: { q?: string; kind?: string; limit?: number } = {}) {
    const entries = searchCraft(String(input.q ?? ""), {
      dir: memoryDir,
      ...(input.kind ? { kind: String(input.kind) } : {}),
      ...(input.limit !== undefined ? { limit: Number(input.limit) } : {}),
    });
    return {
      items: entries.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        keywords: entry.keywords,
        updatedAt: entry.updatedAt,
        preview: entry.body.replace(/\s+/g, " ").slice(0, 180),
      })),
      total: readCraft(memoryDir).length,
    };
  }

  function craftRead(idRaw: string): CraftEntry | undefined {
    const id = String(idRaw ?? "").trim();
    return readCraft(memoryDir).find((entry) => entry.id === id);
  }

  function craftSave(input: CraftWriteInput): CraftWriteResult {
    return writeCraft(input, memoryDir);
  }

  return {
    dir: memoryDir,
    state,
    scene,
    facts,
    trace,
    saveL3,
    craftList,
    craftRead,
    craftSave,
    readL0Span: (ref: { session: string; start: number; end: number }) => readL0Span(ref, sessionsDir),
  };
}

/** 供测试 import 的辅助（不在 HTTP 层使用）。 */
export { readL0Span };
