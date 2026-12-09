/**
 * 记忆工具面：memory_*（L3 身份 / L2 场景 / L1 原子）。
 *
 * ============================================================================
 * 设计要点：默认只碰 L3，往下钻要显式动作
 * ============================================================================
 *
 * 和 skill 工具同构 —— 记忆也是"渐进披露"：
 *
 *   L3 身份画像   常驻在 preamble（不需要工具，也不该每次调用）
 *   memory_recall 搜 L2 索引（标题+摘要），命中后 memory_read 才拿正文
 *   memory_search 搜 L1 原子记忆（一句话事实）
 *   memory_trace  把某条记忆溯源到 sessionId:seq，配合 session_read 回看原文
 *
 * 为什么不在会话开场就把 L2/L1 全塞进上下文：那是慢性撑爆窗口。
 * 人不会每天回顾一生，只会想今天干什么 —— 常驻的只有 L3 + 当前任务。
 *
 * ============================================================================
 * 写入的两条纪律
 * ============================================================================
 *
 * 1. **L3 必须由用户批准**：L3 是身份，写歪了会一直按错误自我认知行事。
 *    所以这里的 memory_write_l3 只在用户明确要求/确认后才该调用，
 *    工具描述和 promptSection 都写明了这一点。
 * 2. **自动蒸馏进候选池**：memory_write_l1 默认 approved=false 进候选池，
 *    人工确认后才进正式库 —— 机器归纳不该直接污染检索结果。
 *
 * ============================================================================
 * 记忆治理（P2）：失效、归档、版本、冷场景
 * ============================================================================
 *
 * 记忆不是只追加的垃圾场，也不是"覆盖即丢历史"的草稿本。对应四组工具：
 *
 *   memory_write_l1(supersedes)  新事实替代旧事实：旧条目标记失效但保留（可溯源）
 *   memory_forget               只失效、不产生新事实（用户明确要求忘记时）
 *   memory_gc / memory_archive  只读巡检 / 把 absorbed 超期条目移入冷归档（不碰候选池）
 *   memory_retire_l2            L2 冷场景（retire / archive）：默认不召回，历史与来源保留
 *
 * 员工作用域（scopedRole）只能写/读自己的记忆：替代、失效、归档这类**全局裁决**
 * 一律拒绝，留给 leader/用户（与 memory_promote / memory_write_l3 同一条纪律）。
 */

import path from "node:path";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import {
  appendL1,
  archiveL1,
  archiveL2,
  autoPromoteL1,
  buildL3Block,
  invalidateL1,
  L1_ARCHIVE_TTL_DAYS,
  L1_AUTO_PROMOTE_MIN_HITS,
  L1_TEXT_MAX_CHARS,
  L3_MAX_CHARS,
  MEMORY_DIR,
  memoryStatus,
  previewArchiveL1,
  promoteL1,
  readL1,
  readL2,
  readRoleL3,
  readTeamL3,
  recallL2,
  retireL2,
  searchL1,
  sourceL1IdsOf,
  supersedeL1,
  traceMemory,
  writeL2,
  writeL3,
} from "../core/memory.ts";
import type { Tool, ToolOutcome } from "../domain/index.ts";

export interface MemoryToolsOptions {
  /** 记忆目录（默认 MEMORY_DIR；测试可注入临时目录） */
  dir?: string;
  /**
   * 当前角色作用域（长期员工传自己的 slug）。
   *
   * 设了它 = **只能碰自己的记忆**：
   * - L1/L2 的 role 缺省填它，传别人的 role 直接拒绝；
   * - 读也只能读这个角色；
   * - L3 身份画像不允许员工自己写（那是 leader/用户的权限）。
   * 根 agent 不传（看全部）。
   */
  role?: string;
}

/** 把 SourceRef 数组渲染成一行，方便模型拼 session_read。 */
function fmtSources(refs: readonly { session: string; start: number; end: number }[]): string {
  if (refs.length === 0) return "（无溯源信息）";
  return refs.map((r) => `${r.session}:${r.start}-${r.end}`).join(", ");
}

export function createMemoryTools(options: MemoryToolsOptions = {}): Tool[] {
  const dir = options.dir ?? MEMORY_DIR;
  /** 员工作用域（undefined = 根 agent，不受限） */
  const scopedRole = options.role?.trim() || undefined;

  /** 解析一次调用的 role：员工只能用自己的；根 agent 照旧。返回错误字符串表示拒绝。 */
  function roleFor(inputRole: unknown): { role?: string } | { error: string } {
    const asked = inputRole === undefined ? "" : String(inputRole).trim();
    if (!scopedRole) return asked ? { role: asked } : {};
    if (asked && asked !== scopedRole) {
      return { error: `员工只能访问自己的记忆（role=${scopedRole}），不能访问 role=${asked} 的记忆。` };
    }
    return { role: scopedRole };
  }

  /**
   * 解析 L2 目标：优先 id（l2_<role>_<client>），否则 role+client。
   * id 形态固定，客户名允许下划线，所以只切前两段。
   */
  function parseL2Target(input: Record<string, unknown>): { role: string; client: string } | { error: string } {
    let role = input.role ? String(input.role).trim() : "";
    let client = input.client ? String(input.client).trim() : "";
    const id = input.id ? String(input.id).trim() : "";
    if ((!role || !client) && id.startsWith("l2_")) {
      const rest = id.slice(3);
      const idx = rest.indexOf("_");
      if (idx > 0) {
        role = role || rest.slice(0, idx);
        client = client || rest.slice(idx + 1);
      }
    }
    if (!role || !client) return { error: "需要 id（l2_<role>_<client>）或同时给 role 与 client。" };
    return { role, client };
  }

  // ─────────────────────── memory_status：先看有什么 ───────────────────────

  const status: Tool = {
    name: "memory_status",
    description:
      "查看记忆库现状：L3 画像字符数、有哪些角色画像、L2 场景记忆条数（含冷场景）、L1 原子记忆条数" +
      "（含失效/已归档）、待审候选条数。不知道记忆里有没有东西时先调它，不要一上来就搜。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    async run(): Promise<ToolOutcome> {
      const st = memoryStatus(dir);
      if (!st.exists) {
        return {
          content:
            `记忆库还不存在（目录：${st.dir}）。\n` +
            "这是正常的：记忆是随对话沉淀出来的，还没有沉淀就什么都没有。\n" +
            "需要开始沉淀时，用 memory_write_l3（身份）或 memory_write_l2（场景）建立第一条。",
        };
      }
      const team = readTeamL3(dir);
      return {
        content: [
          `记忆库：${st.dir}`,
          `L3 团队画像：${team ? `${st.teamL3Chars} 字符` : "（未建立）"}`,
          `L3 角色画像：${st.roleL3.length > 0 ? st.roleL3.join(" / ") : "（无）"}`,
          `L2 场景记忆：${st.l2Count} 条${st.l2Retired > 0 ? `（其中冷场景 ${st.l2Retired} 条，默认不参与召回）` : ""}`,
          `L1 原子记忆：${st.l1Count} 条（正式，现行 ${st.l1Active} / 失效 ${st.l1Invalid}）/ ${st.l1Candidates} 条（待审候选）`,
          `L1 类型：关键词 ${st.l1Keywords} 条 · 结论 ${st.l1Conclusions} 条`,
          `L1 归档：${st.l1Archived} 条（${st.l1ArchiveFiles} 个归档文件，已移出热库）`,
        ].join("\n"),
      };
    },
  };

  // ─────────────────────── memory_recall：搜 L2 索引 ───────────────────────

  const recall: Tool = {
    name: "memory_recall",
    description:
      "按关键词搜索 L2 场景记忆的索引（标题/摘要/标签/客户名），返回命中的条目清单（id、客户、摘要、版本）。" +
      "这是「想起某件事」的入口：先搜到这里，需要细节再用 memory_read 读正文。" +
      "默认不搜 L1（更细的事实用 memory_search），也不返回冷场景（include_retired=true 才看得到）。" +
      "搜不到就说没有，不要编。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.MEMORY,
      render: () =>
        `关于记忆（L3 身份 / L2 场景 / L1 关键词+结论）：
- **L3 已经常驻在你的上下文里**（如果记忆库有的话），不需要用工具取。它回答"我是谁、我们在哪个阶段"。
- 想不起"这件事当时怎么定的/走到哪了" → memory_recall 搜 L2 场景记忆，命中后用 memory_read 读正文。
- 想知道某个具体事实（预算、决策人、某句话）或某个关键词 → memory_search 搜 L1。
- L1 分两类：**keyword（关键词）**与 **conclusion（关键结论）**；看板按关键词把结论聚成 L2 场景。
- 记忆可疑、需要核对原文 → memory_trace 拿到 sessionId:seq，再用 session_read 回看；L2 会先列出它的 L1 来源。
- **默认不要去翻记忆**：只有当前任务确实缺上下文时才查。想起全部历史不是聪明，是浪费。
- 搜不到就直说没有，不要用记忆里没有的东西编造"我们之前聊过"。
- **你有权更新 L3**（身份/长期关系/当前阶段有实质变化时用 memory_write_l3，写清 reason；不要频繁改）。
- 普通事实用 memory_write_l1（keyword/conclusion 两类都可写）/ memory_write_l2。
- 事实被推翻/用户要求忘记 → memory_write_l1 带 supersedes（旧条目标记失效但保留，可追溯）或 memory_forget；
  **记忆不物理删除**，旧条目检索默认不再返回。
- L2 更新会保留历史版本（revision）；项目结束/长期不用的场景用 memory_retire_l2 转冷场景（不参与默认召回，正文仍可读）。
- 记忆库维护：memory_gc 只读巡检（可归档多少、失效多少），memory_archive 把已吸收且超期的旧事实移入冷归档。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "关键词（多个词用空格分隔，命中任一即算）" },
        role: { type: "string", description: "只看某个角色的记忆（如 sales / dev），缺省看全部" },
        limit: { type: "integer", description: "最多返回几条（默认 5）" },
        include_retired: { type: "boolean", description: "是否连冷场景（已退役）一起搜（默认 false）" },
      },
      required: ["query"],
    },
    async run(input): Promise<ToolOutcome> {
      const query = String(input.query ?? "").trim();
      if (!query) return { content: "错误：query 不能为空。", isError: true };
      const role = roleFor(input.role);
      if ("error" in role) return { content: `错误：${role.error}`, isError: true };
      const hits = recallL2(query, {
        dir,
        ...(role.role ? { role: role.role } : {}),
        ...(input.limit !== undefined ? { limit: Math.max(1, Number(input.limit)) } : {}),
        ...(input.include_retired === true ? { includeRetired: true } : {}),
      });
      if (hits.length === 0) {
        return { content: `记忆里没有匹配「${query}」的场景记忆。不要据此编造，直接说明没有相关记录。` };
      }
      return {
        content:
          `找到 ${hits.length} 条场景记忆（用 memory_read 读正文）：\n` +
          hits
            .map(
              (m) =>
                `- ${m.id} · ${m.title}${m.retiredAt ? "（冷场景）" : ""}\n` +
                `  客户：${m.client ?? "—"} · 角色：${m.role ?? "—"} · 版本：r${m.revision ?? 1} · 更新：${m.updatedAt}\n` +
                `  摘要：${m.summary}`,
            )
            .join("\n"),
      };
    },
  };

  // ─────────────────────── memory_read：读 L2 正文 ───────────────────────

  const read: Tool = {
    name: "memory_read",
    description:
      "读一篇 L2 场景记忆的全文。参数可以是 memory_recall 给出的 id（形如 l2_<role>_<client>），" +
      "也可以直接给 role + client。只在摘要不足以回答时才读全文。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "场景记忆 id（l2_<role>_<client>）" },
        role: { type: "string", description: "角色名（不给 id 时用）" },
        client: { type: "string", description: "客户名（不给 id 时用）" },
      },
    },
    async run(input): Promise<ToolOutcome> {
      const target = parseL2Target(input);
      if ("error" in target) return { content: `错误：${target.error}`, isError: true };
      if (scopedRole && target.role !== scopedRole) {
        return { content: `错误：员工只能读自己的记忆（role=${scopedRole}）。`, isError: true };
      }
      const text = readL2(target.role, target.client, dir);
      if (!text) {
        return { content: `没有找到角色 ${target.role} 下客户 ${target.client} 的场景记忆。`, isError: true };
      }
      return { content: text };
    },
  };

  // ─────────────────────── memory_search：搜 L1 ───────────────────────

  const search: Tool = {
    name: "memory_search",
    description:
      "在 L1 原子记忆里按关键词搜索（一句话一条事实）。比 memory_recall 更细：" +
      "适合找具体事实（预算数字、决策人姓名、某次承诺）。默认只搜正式库、不含待审候选，" +
      "也不返回已失效（被替代/forget）的条目；查历史时才用 include_invalid=true。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "关键词（空格分隔）" },
        role: { type: "string", description: "只看某角色的事实" },
        client: { type: "string", description: "只看某客户的事实" },
        limit: { type: "integer", description: "最多返回几条（默认 10）" },
        include_candidates: { type: "boolean", description: "是否连待审候选一起搜（默认 false）" },
        include_invalid: { type: "boolean", description: "是否连已失效的旧事实一起搜（默认 false；显式查历史用）" },
      },
      required: ["query"],
    },
    async run(input): Promise<ToolOutcome> {
      const query = String(input.query ?? "").trim();
      if (!query) return { content: "错误：query 不能为空。", isError: true };
      const role = roleFor(input.role);
      if ("error" in role) return { content: `错误：${role.error}`, isError: true };
      const hits = searchL1(query, {
        dir,
        ...(role.role ? { role: role.role } : {}),
        ...(input.client ? { client: String(input.client) } : {}),
        ...(input.limit !== undefined ? { limit: Math.max(1, Number(input.limit)) } : {}),
        ...(input.include_candidates === true ? { includeCandidates: true } : {}),
        ...(input.include_invalid === true ? { includeInvalid: true } : {}),
      });
      if (hits.length === 0) return { content: `L1 里没有匹配「${query}」的原子记忆。` };
      const fmtFlags = (m: (typeof hits)[number]): string => {
        const flags: string[] = [];
        if (m.absorbed) flags.push("已吸收");
        if (m.invalidAt || m.supersededBy) flags.push("已失效");
        return flags.length > 0 ? ` · ${flags.join(" · ")}` : "";
      };
      const fmtKind = (m: (typeof hits)[number]): string =>
        m.kind === "keyword" ? "[关键词]" : "[结论]";
      const fmtKeywords = (m: (typeof hits)[number]): string =>
        (m.keywords ?? []).length > 0 ? ` · 关键词：${(m.keywords ?? []).join(", ")}` : "";
      return {
        content:
          `找到 ${hits.length} 条原子记忆（括号里是溯源，可用 memory_trace 展开）：\n` +
          hits
            .map(
              (m) =>
                `- ${m.id} ${fmtKind(m)} ${m.text}${m.note ? `（${m.note}）` : ""}（${m.client ?? "—"}${fmtKeywords(m)}${fmtFlags(m)}）`,
            )
            .join("\n"),
      };
    },
  };

  // ─────────────────────── memory_trace：溯源 ───────────────────────

  const trace: Tool = {
    name: "memory_trace",
    description:
      "把一条记忆追溯到它的出处：返回 sessionId + 事件区间，配合 session_read 就能回看原文。" +
      "平时不需要用；只有记忆可疑、或用户问「这是从哪来的」时才溯源。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "记忆 id（l1_xxx 或 l2_<role>_<client>）" },
      },
      required: ["id"],
    },
    async run(input): Promise<ToolOutcome> {
      const id = String(input.id ?? "").trim();
      if (!id) return { content: "错误：id 不能为空。", isError: true };
      if (scopedRole && id.startsWith("l2_")) {
        const role = id.slice(3).split("_")[0] ?? "";
        if (role !== scopedRole) {
          return { content: `错误：员工只能追溯自己的记忆（role=${scopedRole}）。`, isError: true };
        }
      }
      const refs = traceMemory(id, dir);
      if (!refs) return { content: `没有找到 id 为 ${id} 的记忆。`, isError: true };

      // L2 → L1 → L0 的级联溯源：先把这篇场景引用的 L1 事实列出来，再给 L0 区间。
      let l1Section = "";
      if (id.startsWith("l2_")) {
        const l1Ids = sourceL1IdsOf(id, dir) ?? [];
        if (l1Ids.length > 0) {
          const lines = l1Ids.slice(0, 20).map((l1id) => {
            const l1Refs = traceMemory(l1id, dir) ?? [];
            return `- ${l1id}${l1Refs.length > 0 ? ` → ${fmtSources(l1Refs)}` : ""}`;
          });
          l1Section = `\nL1 来源（${l1Ids.length} 条）：\n${lines.join("\n")}\n`;
        } else {
          l1Section = "\nL1 来源：这篇 L2 没有记录 L1 来源（旧数据或手工写入）。\n";
        }
      }

      if (refs.length === 0) {
        return { content: `记忆 ${id} 存在，但没有溯源信息（可能是手工写入的）。${l1Section}` };
      }
      return {
        content:
          `记忆 ${id} 的出处：${fmtSources(refs)}\n` +
          l1Section +
          "用 session_read 读对应会话的那段事件即可核对原文。",
      };
    },
  };

  // ─────────────────────── memory_write_l1：记一条事实 ───────────────────────

  const writeL1Tool: Tool = {
    name: "memory_write_l1",
    description:
      "记一条原子记忆（上限 " +
      L1_TEXT_MAX_CHARS +
      " 字符）。默认写进**待审候选池**，approve=true 才进正式库。" +
      "kind=keyword 记关键词（text 就是词本身，note 写一句说明）；kind=conclusion 记关键结论/事实。" +
      "适合记：预算数字、决策人、客户明确表态、踩过的坑。" +
      "不要记流水账，也不要记能从别处推出的事。" +
      "**旧事实被推翻时**传 supersedes=[旧 id...]（需 approve=true）：新事实进正式库，旧条目标记失效但保留可追溯。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        text: { type: "string", description: "关键词本身，或一句话关键结论（原子、可独立理解）" },
        kind: {
          type: "string",
          enum: ["keyword", "conclusion"],
          description: "keyword=关键词条目；conclusion=关键结论/事实（默认）",
        },
        keywords: {
          type: "array",
          items: { type: "string" },
          description: "这条记忆对应的关键词（结论条目建议 1-8 个；关键词条目可省略）",
        },
        note: { type: "string", description: "关键词条目的一句话说明（仅 kind=keyword 时有意义）" },
        role: { type: "string", description: "所属角色（sales / dev / ...）" },
        client: { type: "string", description: "所属客户/项目/研究方向（L2 场景归组键）" },
        tags: { type: "array", items: { type: "string" }, description: "标签，便于检索" },
        approve: { type: "boolean", description: "true = 直接进正式库（默认 false 进候选池）" },
        supersedes: {
          type: "array",
          items: { type: "string" },
          description: "要替代的旧事实 id 列表（旧条目标记失效、不删除；须 approve=true，且只有 leader/用户可用）",
        },
        reason: { type: "string", description: "替代/失效原因（写进旧条目的 invalidReason）" },
      },
      required: ["text"],
    },
    async run(input): Promise<ToolOutcome> {
      const text = String(input.text ?? "").trim();
      if (!text) return { content: "错误：text 不能为空。", isError: true };
      const role = roleFor(input.role);
      if ("error" in role) return { content: `错误：${role.error}`, isError: true };
      const tags = Array.isArray(input.tags) ? (input.tags as unknown[]).map((t) => String(t)) : [];
      const keywords = Array.isArray(input.keywords) ? (input.keywords as unknown[]).map((t) => String(t)) : [];
      const kind = input.kind === "keyword" || input.kind === "conclusion" ? input.kind : undefined;
      const noteText = input.note ? String(input.note).trim() : undefined;
      const supersedes = Array.isArray(input.supersedes)
        ? (input.supersedes as unknown[]).map((x) => String(x).trim()).filter(Boolean)
        : [];

      // 对账路径：用一条新事实替代旧事实（旧条目只失效、不删除）
      if (supersedes.length > 0) {
        if (scopedRole) {
          return {
            content: `错误：员工（role=${scopedRole}）不能替代正式库里的旧事实，需由 leader 或用户确认。`,
            isError: true,
          };
        }
        if (input.approve !== true) {
          return {
            content:
              "错误：supersedes 需要同时传 approve=true —— 替代旧事实必须让新事实进正式库，" +
              "否则旧条目失效了却没有现行事实可用。",
            isError: true,
          };
        }
        const result = supersedeL1(
          supersedes,
          {
            text,
            tags,
            ...(kind ? { kind } : {}),
            ...(keywords.length > 0 ? { keywords } : {}),
            ...(noteText ? { note: noteText } : {}),
            ...(role.role ? { role: role.role } : {}),
            ...(input.client ? { client: String(input.client) } : {}),
          },
          { approved: true, dir, ...(input.reason ? { invalidReason: String(input.reason) } : {}) },
        );
        if (!result.ok || !result.newFact) {
          return { content: `错误：${result.reason ?? "替代失败"}`, isError: true };
        }
        const lines = [
          `已写入新事实并替代旧事实。`,
          `新事实：${result.newFact.id}  ${result.newFact.text}`,
          `旧条目已标记失效（未删除，仍可 memory_trace 溯源）：${
            result.superseded.length > 0 ? result.superseded.join(", ") : "（无）"
          }`,
        ];
        if (result.missing.length > 0) lines.push(`没找到的旧 id（已忽略）：${result.missing.join(", ")}`);
        const st = memoryStatus(dir);
        lines.push(`现在：L1 现行 ${st.l1Active} 条 / 失效 ${st.l1Invalid} 条。`);
        return { content: lines.join("\n") };
      }

      // 员工不能自行把记忆放进正式库：候选池留给 leader/用户审。
      const approved = input.approve === true && !scopedRole;
      const entry = appendL1(
        {
          text,
          tags,
          ...(kind ? { kind } : {}),
          ...(keywords.length > 0 ? { keywords } : {}),
          ...(noteText ? { note: noteText } : {}),
          ...(role.role ? { role: role.role } : {}),
          ...(input.client ? { client: String(input.client) } : {}),
        },
        { approved, dir },
      );
      if (!entry) return { content: "错误：写入失败（内容为空）。", isError: true };
      const where = approved ? "正式库" : "候选池（待审）";
      const note =
        approved
          ? ""
          : scopedRole
            ? "\n提示：员工写入只进候选池，由 leader 或用户审阅后再进正式库。"
            : "\n提示：候选池不参与默认检索。确认这条准确后，可用 memory_write_l1 带 approve=true 再写一次。";
      return { content: `已记入 L1 ${where}：${entry.id}\n${entry.text}${note}` };
    },
  };

  // ─────────────────────── memory_promote：候选 → 正式库 ───────────────────────

  const promoteTool: Tool = {
    name: "memory_promote",
    description:
      "把 L1 候选池里的条目晋升进正式库（候选由压缩时自动蒸馏产出，默认不参与检索）。" +
      "两种用法：给 ids 精确批准指定候选；或 auto=true 按重复次数自动转正" +
      `（同一条事实被独立蒸馏 ≥${L1_AUTO_PROMOTE_MIN_HITS} 次即视为稳定）。` +
      "晋升时会与正式库判重，重复文本直接丢弃。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "要晋升的候选 id 列表" },
        auto: { type: "boolean", description: "true = 按重复次数规则自动晋升，忽略 ids" },
        minOccurrences: {
          type: "integer",
          description: `auto 模式下的重复阈值（默认 ${L1_AUTO_PROMOTE_MIN_HITS}，最小 2）`,
        },
      },
    },
    async run(input): Promise<ToolOutcome> {
      // 员工不能自行决定什么进正式库：那是 leader/用户的裁决权。
      if (scopedRole) {
        return {
          content: `错误：员工（role=${scopedRole}）不能晋升候选，需由 leader 或用户批准。`,
          isError: true,
        };
      }
      const useAuto = input.auto === true;
      const rawIds = Array.isArray(input.ids) ? (input.ids as unknown[]).map((x) => String(x).trim()) : [];
      const ids = rawIds.filter(Boolean);
      if (!useAuto && ids.length === 0) {
        return { content: "错误：要么给 ids，要么 auto=true。", isError: true };
      }
      const minOccurrences =
        typeof input.minOccurrences === "number" && Number.isFinite(input.minOccurrences)
          ? Math.max(2, Math.trunc(input.minOccurrences))
          : L1_AUTO_PROMOTE_MIN_HITS;

      try {
        const result = useAuto
          ? autoPromoteL1({ minOccurrences, dir })
          : promoteL1(ids, dir);
        const lines: string[] = [];
        if (result.promoted.length === 0 && result.dropped.length === 0) {
          lines.push(
            useAuto
              ? `候选池里没有重复 ≥${minOccurrences} 次的条目，本次未晋升任何记忆。`
              : "没有匹配到可晋升的候选（id 可能已处理过）。",
          );
        } else {
          lines.push(
            `已晋升 ${result.promoted.length} 条进 L1 正式库，丢弃 ${result.dropped.length} 条重复候选。`,
          );
          for (const m of result.promoted) lines.push(`  + ${m.id}  ${m.text}`);
        }
        const st = memoryStatus(dir);
        lines.push(`现在：L1 正式 ${st.l1Count} 条 / 候选 ${st.l1Candidates} 条。`);
        return { content: lines.join("\n") };
      } catch (err) {
        return { content: `错误：${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };

  // ─────────────────────── memory_forget：标记失效（不删除） ───────────────────────

  const forgetTool: Tool = {
    name: "memory_forget",
    description:
      "把 L1 原子记忆标记失效（**不物理删除**）：默认检索不再返回，但正文与溯源保留，仍可 memory_trace 审计。" +
      "用于用户明确要求忘记、或事实已被推翻但**没有**新事实可替代（有替代事实请用 memory_write_l1 的 supersedes）。" +
      "只有 leader/用户可用。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "要标记失效的 L1 id 列表（l1_xxx）" },
        reason: { type: "string", description: "失效原因（写进 invalidReason，便于日后审计）" },
      },
      required: ["ids"],
    },
    async run(input): Promise<ToolOutcome> {
      if (scopedRole) {
        return {
          content: `错误：员工（role=${scopedRole}）不能全局失效记忆，需由 leader 或用户确认。`,
          isError: true,
        };
      }
      const ids = Array.isArray(input.ids) ? (input.ids as unknown[]).map((x) => String(x).trim()).filter(Boolean) : [];
      if (ids.length === 0) return { content: "错误：ids 不能为空。", isError: true };
      const result = invalidateL1(ids, { dir, ...(input.reason ? { reason: String(input.reason) } : {}) });
      if (!result.ok) return { content: `错误：${result.reason ?? "标记失败"}`, isError: true };
      const lines = [
        `已确认失效 ${result.invalidated.length} 条 L1（未删除，仍可 memory_trace 溯源）：` +
          (result.invalidated.length > 0 ? result.invalidated.join(", ") : "（无）"),
      ];
      if (result.missing.length > 0) lines.push(`没找到的 id（已忽略）：${result.missing.join(", ")}`);
      const st = memoryStatus(dir);
      lines.push(`现在：L1 现行 ${st.l1Active} 条 / 失效 ${st.l1Invalid} 条。`);
      return { content: lines.join("\n") };
    },
  };

  // ─────────────────────── memory_archive：热库上界（冷归档） ───────────────────────

  /** 把 olderThanDays 归一成合法天数（与 core 的默认值保持一致）。 */
  function archiveDays(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.trunc(value))
      : L1_ARCHIVE_TTL_DAYS;
  }

  function archivePreviewText(days: number, includeInvalid: boolean): string {
    const preview = previewArchiveL1({ dir, olderThanDays: days, includeInvalid });
    if (preview.total === 0) {
      return `没有满足条件的 L1：需要「已被 L2 吸收(absorbed)」且 createdAt 早于 ${days} 天前。`;
    }
    const byMonth = Object.entries(preview.byMonth)
      .map(([month, n]) => `${month}：${n} 条`)
      .join("；");
    const sample = preview.eligible
      .slice(0, 5)
      .map((m) => `  - ${m.id}  ${m.text.slice(0, 60)}`)
      .join("\n");
    return (
      `可归档 ${preview.total} 条（absorbed 且超过 ${days} 天${includeInvalid ? "，含失效条目" : ""}）：${byMonth}\n` +
      sample +
      (preview.total > 5 ? `\n  …（还有 ${preview.total - 5} 条）` : "")
    );
  }

  const archiveTool: Tool = {
    name: "memory_archive",
    description:
      "把 L1 正式库里「已被 L2 吸收(absorbed) 且超过 TTL」的旧事实移入冷归档 " +
      "（L1-archive-YYYY-MM.jsonl），保留 id/sourceSeqs 与正文，仍可溯源。" +
      "**只动正式库热文件，不碰候选池**。dryRun=true 只预览不写盘。" +
      "这是记忆库维护动作，只有 leader/用户可用。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        olderThanDays: {
          type: "integer",
          description: `归档 TTL（天，默认 ${L1_ARCHIVE_TTL_DAYS}；0 = 所有已吸收条目都算超期）`,
        },
        dryRun: { type: "boolean", description: "true = 只预览可归档条目，不写盘" },
        includeInvalid: { type: "boolean", description: "是否把「已失效且超期」的条目一起归档（默认 false）" },
      },
    },
    async run(input): Promise<ToolOutcome> {
      if (scopedRole) {
        return {
          content: `错误：归档是全局记忆库维护动作，需由 leader 或用户执行（员工 role=${scopedRole} 不能归档）。`,
          isError: true,
        };
      }
      const days = archiveDays(input.olderThanDays);
      const includeInvalid = input.includeInvalid === true;
      if (input.dryRun === true) {
        return { content: `预演（未写盘）：\n${archivePreviewText(days, includeInvalid)}` };
      }
      const result = archiveL1({ dir, olderThanDays: days, includeInvalid });
      if (!result.ok) return { content: `错误：${result.reason ?? "归档失败"}`, isError: true };
      if (result.archived.length === 0) {
        return { content: `没有满足条件的条目，本次未归档任何记忆。\n${archivePreviewText(days, includeInvalid)}` };
      }
      const st = memoryStatus(dir);
      return {
        content: [
          `已归档 ${result.archived.length} 条 L1 到冷归档（未删除、可溯源）。`,
          `归档文件：${result.files.map((f) => path.basename(f)).join(", ")}`,
          `热库剩余：${result.hotCount} 条；候选池：${result.candidatesCount} 条（归档不触碰候选池）。`,
          `当前状态：L1 正式 ${st.l1Count} 条（现行 ${st.l1Active} / 失效 ${st.l1Invalid}）/ 已归档 ${st.l1Archived} 条。`,
        ].join("\n"),
      };
    },
  };

  // ─────────────────────── memory_gc：只读巡检 ───────────────────────

  const gcTool: Tool = {
    name: "memory_gc",
    description:
      "**只读**巡检记忆库卫生状况：L1 现行/失效/已归档/可归档（absorbed 且超 TTL）、候选池、L2 冷场景。" +
      "不修改任何文件；要真正归档用 memory_archive。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        olderThanDays: { type: "integer", description: `按多少天 TTL 评估可归档量（默认 ${L1_ARCHIVE_TTL_DAYS}）` },
        includeInvalid: { type: "boolean", description: "失效且超期的 L1 是否也算可归档（默认 false）" },
      },
    },
    async run(input): Promise<ToolOutcome> {
      const days = archiveDays(input.olderThanDays);
      const includeInvalid = input.includeInvalid === true;
      const st = memoryStatus(dir);
      const preview = previewArchiveL1({ dir, olderThanDays: days, includeInvalid });
      return {
        content: [
          `记忆库巡检（只读，未改动任何文件）：${st.dir}`,
          `L1 正式：${st.l1Count} 条（现行 ${st.l1Active} / 失效 ${st.l1Invalid}）；已归档：${st.l1Archived} 条（${st.l1ArchiveFiles} 个文件）；候选池：${st.l1Candidates} 条`,
          `按 TTL ${days} 天可归档：${preview.total} 条`,
          `L2：${st.l2Count} 条（冷场景 ${st.l2Retired} 条；冷场景默认不参与召回，正文仍可读）`,
          preview.total > 0
            ? "提示：可归档量不为 0，需要时可调 memory_archive（先 dryRun=true 预览）。"
            : "当前无需归档。",
        ].join("\n"),
      };
    },
  };

  // ─────────────────────── memory_retire_l2：冷场景 ───────────────────────

  const retireL2Tool: Tool = {
    name: "memory_retire_l2",
    description:
      "把一篇 L2 场景转为**冷场景**：默认不再参与 memory_recall 召回，但正文章节、版本历史、sourceL1Ids 全部保留，" +
      "仍可 memory_read / memory_trace。mode=archive 会进一步把正文移到 L2-archive/ 冷存储（索引仍保留）。" +
      "用于项目结束 / 长期不用的场景；重新写入正文会自动复活。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "场景记忆 id（l2_<role>_<client>）" },
        role: { type: "string", description: "角色名（不给 id 时用）" },
        client: { type: "string", description: "客户名（不给 id 时用）" },
        mode: { type: "string", enum: ["retire", "archive"], description: "retire = 只标冷场景（默认）；archive = 正文移入冷存储" },
        reason: { type: "string", description: "退役原因（记入 retiredReason）" },
      },
    },
    async run(input): Promise<ToolOutcome> {
      const target = parseL2Target(input);
      if ("error" in target) return { content: `错误：${target.error}`, isError: true };
      if (scopedRole && target.role !== scopedRole) {
        return { content: `错误：员工只能处理自己的记忆（role=${scopedRole}）。`, isError: true };
      }
      const mode = input.mode === "archive" ? "archive" : "retire";
      const result =
        mode === "archive"
          ? archiveL2(target.role, target.client, {
              dir,
              ...(input.reason ? { reason: String(input.reason) } : {}),
            })
          : retireL2(target.role, target.client, {
              dir,
              ...(input.reason ? { reason: String(input.reason) } : {}),
            });
      if (!result.ok || !result.meta) return { content: `错误：${result.reason ?? "操作失败"}`, isError: true };
      const meta = result.meta;
      const lines = [
        `${mode === "archive" ? "已归档（冷存储）" : "已转为冷场景"}：${meta.id}（当前版本 r${meta.revision ?? 1}）`,
        `历史版本：${(meta.history ?? []).length} 个旧版本仍在索引中可追溯`,
        `sourceL1Ids：${meta.sourceL1Ids.length} 条（累计保留，L2→L1→L0 链路未断）`,
        "冷场景默认不参与 memory_recall；需要时仍可用 memory_read 读正文、memory_trace 溯源。",
      ];
      if (meta.archivedPath) lines.push(`归档正文：${meta.archivedPath}`);
      return { content: lines.join("\n") };
    },
  };

  // ─────────────────────── memory_write_l2：写一篇场景 ───────────────────────

  const writeL2Tool: Tool = {
    name: "memory_write_l2",
    description:
      "写/更新一篇 L2 场景记忆（按客户切：一个客户一个文件）。" +
      "用于把一段经历压成可复用的脉络：客户背景、谈到哪一步、关键决定、下一步。" +
      "同一 role+client 再写会更新正文，**旧版本保留在 revision 历史里**（可追溯），" +
      "sourceL1Ids 累计只增不减；已退役的冷场景重新写入会复活。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        role: { type: "string", description: "角色（sales / dev / ...）；员工缺省用自己的角色" },
        client: { type: "string", description: "客户名（同时会用于文件名，不能含路径分隔符）" },
        title: { type: "string", description: "这篇的标题（一句话说清是什么事）" },
        summary: { type: "string", description: "摘要（用于检索命中，1~2 句）" },
        content: { type: "string", description: "正文（Markdown，建议 500~3000 字；按关键词组织结论）" },
        tags: { type: "array", items: { type: "string" }, description: "标签" },
        keywords: { type: "array", items: { type: "string" }, description: "场景关键词（3-12 个，用于按维度召回）" },
      },
      required: ["client", "title", "summary", "content"],
    },
    async run(input): Promise<ToolOutcome> {
      const role = roleFor(input.role);
      if ("error" in role) return { content: `错误：${role.error}`, isError: true };
      if (!role.role) return { content: "错误：缺少 role（根 agent 必须显式给角色）。", isError: true };
      const client = String(input.client ?? "").trim();
      const title = String(input.title ?? "").trim();
      const summary = String(input.summary ?? "").trim();
      const content = String(input.content ?? "").trim();
      if (!client || !title || !content) {
        return { content: "错误：client / title / content 都不能为空。", isError: true };
      }
      try {
        const meta = writeL2(
          {
            role: role.role,
            client,
            title,
            summary: summary || title,
            content,
            tags: Array.isArray(input.tags) ? (input.tags as unknown[]).map((t) => String(t)) : [],
            keywords: Array.isArray(input.keywords) ? (input.keywords as unknown[]).map((t) => String(t)) : [],
          },
          dir,
        );
        return {
          content: `已写入 L2 场景记忆：${meta.id}\n标题：${meta.title}\n文件：${meta.path}\n摘要：${meta.summary}`,
        };
      } catch (err) {
        return { content: `错误：${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };

  // ─────────────────────── memory_write_l3：身份画像（leader 可直接更新） ───────────────────────

  const writeL3Tool: Tool = {
    name: "memory_write_l3",
    description:
      "写 L3 身份画像（团队级，或某个角色级）。**leader（甲维斯）有权直接更新**：" +
      "只在身份、长期关系、当前阶段有实质变化时改，写清 reason；不要每轮都改。" +
      "上限 " +
      L3_MAX_CHARS +
      " 字符，超长会拒绝而不是截断。" +
      "画像只写「我是谁 / 我们是什么关系 / 当前在哪个阶段」，细节归 L2，硬规则归 anchor。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        content: { type: "string", description: "画像全文（叙事性，不要写成清单）" },
        role: { type: "string", description: "写某个角色的画像；缺省写团队画像" },
        reason: { type: "string", description: "这次改了什么（会记入 L3-history 便于回滚）" },
      },
      required: ["content"],
    },
    async run(input): Promise<ToolOutcome> {
      if (scopedRole) {
        return {
          content:
            "错误：L3 身份画像是 leader/用户的权限，员工不能自行写入。" +
            "需要沉淀结论时用 memory_write_l2（自己的角色）或把结论写进汇报。",
          isError: true,
        };
      }
      const content = String(input.content ?? "").trim();
      if (!content) return { content: "错误：content 不能为空。", isError: true };
      const role = input.role ? String(input.role).trim() : undefined;
      const result = writeL3(content, {
        dir,
        ...(role ? { role } : {}),
        ...(input.reason ? { reason: String(input.reason) } : {}),
      });
      if (!result.ok) return { content: `写入被拒绝：${result.reason}`, isError: true };
      const scope = role ? `角色「${role}」` : "团队";
      const prevNote = role ? readRoleL3(role, dir) : readTeamL3(dir);
      return {
        content:
          `已更新 ${scope} L3 画像（${result.chars} 字符，上限 ${L3_MAX_CHARS}）。\n` +
          "变更已记入 L3-history.jsonl，可回滚。\n" +
          "注意：L3 会在**下一轮**随 preamble 注入；本轮上下文里还是旧的。",
      };
    },
  };

  const tools = [
    status,
    recall,
    read,
    search,
    trace,
    writeL1Tool,
    promoteTool,
    forgetTool,
    archiveTool,
    gcTool,
    writeL2Tool,
    retireL2Tool,
    writeL3Tool,
  ];
  return tools;
}

/** 供装配层判断"记忆库有没有内容"时用（有内容才注入 L3 段、才注册工具）。 */
export function hasMemory(dir: string = MEMORY_DIR): boolean {
  const st = memoryStatus(dir);
  return (
    st.teamL3Chars > 0 ||
    st.roleL3.length > 0 ||
    st.l2Count > 0 ||
    st.l1Count > 0 ||
    st.l1Archived > 0
  );
}

/** 供 preamble 装配时取 L3 文本。 */
export function memoryBlockFor(role: string | undefined, dir: string = MEMORY_DIR): string | undefined {
  return buildL3Block({ dir, ...(role ? { role } : {}) })?.text;
}

export { readL1 };
