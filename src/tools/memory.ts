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
 */

import { SECTION_ORDERS } from "../core/system-prompt.ts";
import {
  appendL1,
  buildL3Block,
  L1_TEXT_MAX_CHARS,
  L3_MAX_CHARS,
  MEMORY_DIR,
  memoryStatus,
  readL1,
  readL2,
  readRoleL3,
  readTeamL3,
  recallL2,
  searchL1,
  traceMemory,
  writeL2,
  writeL3,
} from "../core/memory.ts";
import type { Tool, ToolOutcome } from "../domain/index.ts";

export interface MemoryToolsOptions {
  /** 记忆目录（默认 MEMORY_DIR；测试可注入临时目录） */
  dir?: string;
  /** 当前角色（子代理按角色注入记忆时用；根代理没有角色） */
  role?: string;
}

/** 把 SourceRef 数组渲染成一行，方便模型拼 session_read。 */
function fmtSources(refs: readonly { session: string; start: number; end: number }[]): string {
  if (refs.length === 0) return "（无溯源信息）";
  return refs.map((r) => `${r.session}:${r.start}-${r.end}`).join(", ");
}

export function createMemoryTools(options: MemoryToolsOptions = {}): Tool[] {
  const dir = options.dir ?? MEMORY_DIR;

  // ─────────────────────── memory_status：先看有什么 ───────────────────────

  const status: Tool = {
    name: "memory_status",
    description:
      "查看记忆库现状：L3 画像字符数、有哪些角色画像、L2 场景记忆条数、L1 原子记忆条数、" +
      "以及待审候选条数。不知道记忆里有没有东西时先调它，不要一上来就搜。",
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
          `L2 场景记忆：${st.l2Count} 条`,
          `L1 原子记忆：${st.l1Count} 条（正式）/ ${st.l1Candidates} 条（待审候选）`,
        ].join("\n"),
      };
    },
  };

  // ─────────────────────── memory_recall：搜 L2 索引 ───────────────────────

  const recall: Tool = {
    name: "memory_recall",
    description:
      "按关键词搜索 L2 场景记忆的索引（标题/摘要/标签/客户名），返回命中的条目清单（id、客户、摘要）。" +
      "这是「想起某件事」的入口：先搜到这里，需要细节再用 memory_read 读正文。" +
      "默认不搜 L1（更细的事实用 memory_search）。搜不到就说没有，不要编。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.MEMORY,
      render: () =>
        `关于记忆（L3 身份 / L2 场景 / L1 原子）：
- **L3 已经常驻在你的上下文里**（如果记忆库有的话），不需要用工具取。它回答"我是谁、我们在哪个阶段"。
- 想不起"这件事当时怎么定的/走到哪了" → memory_recall 搜 L2 场景记忆，命中后用 memory_read 读正文。
- 想知道某个具体事实（预算、决策人、某句话） → memory_search 搜 L1 原子记忆。
- 记忆可疑、需要核对原文 → memory_trace 拿到 sessionId:seq，再用 session_read 回看。
- **默认不要去翻记忆**：只有当前任务确实缺上下文时才查。想起全部历史不是聪明，是浪费。
- 搜不到就直说没有，不要用记忆里没有的东西编造"我们之前聊过"。
- memory_write_l3 是**身份级**写入，必须用户明确同意才能调；普通事实用 memory_write_l1 / memory_write_l2。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "关键词（多个词用空格分隔，命中任一即算）" },
        role: { type: "string", description: "只看某个角色的记忆（如 sales / dev），缺省看全部" },
        limit: { type: "integer", description: "最多返回几条（默认 5）" },
      },
      required: ["query"],
    },
    async run(input): Promise<ToolOutcome> {
      const query = String(input.query ?? "").trim();
      if (!query) return { content: "错误：query 不能为空。", isError: true };
      const hits = recallL2(query, {
        dir,
        ...(input.role ? { role: String(input.role) } : {}),
        ...(input.limit !== undefined ? { limit: Math.max(1, Number(input.limit)) } : {}),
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
                `- ${m.id} · ${m.title}\n  客户：${m.client ?? "—"} · 角色：${m.role ?? "—"} · 更新：${m.updatedAt}\n  摘要：${m.summary}`,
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
      let role = input.role ? String(input.role) : "";
      let client = input.client ? String(input.client) : "";
      const id = input.id ? String(input.id) : "";
      // id 形态固定 l2_<role>_<client>，拆出来即可（客户名里允许下划线，所以只切前两段）
      if ((!role || !client) && id.startsWith("l2_")) {
        const rest = id.slice(3);
        const idx = rest.indexOf("_");
        if (idx > 0) {
          role = role || rest.slice(0, idx);
          client = client || rest.slice(idx + 1);
        }
      }
      if (!role || !client) {
        return { content: "错误：需要 id（l2_<role>_<client>）或同时给 role 与 client。", isError: true };
      }
      const text = readL2(role, client, dir);
      if (!text) {
        return { content: `没有找到角色 ${role} 下客户 ${client} 的场景记忆。`, isError: true };
      }
      return { content: text };
    },
  };

  // ─────────────────────── memory_search：搜 L1 ───────────────────────

  const search: Tool = {
    name: "memory_search",
    description:
      "在 L1 原子记忆里按关键词搜索（一句话一条事实）。比 memory_recall 更细：" +
      "适合找具体事实（预算数字、决策人姓名、某次承诺）。默认只搜正式库，不含待审候选。",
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
      },
      required: ["query"],
    },
    async run(input): Promise<ToolOutcome> {
      const query = String(input.query ?? "").trim();
      if (!query) return { content: "错误：query 不能为空。", isError: true };
      const hits = searchL1(query, {
        dir,
        ...(input.role ? { role: String(input.role) } : {}),
        ...(input.client ? { client: String(input.client) } : {}),
        ...(input.limit !== undefined ? { limit: Math.max(1, Number(input.limit)) } : {}),
        ...(input.include_candidates === true ? { includeCandidates: true } : {}),
      });
      if (hits.length === 0) return { content: `L1 里没有匹配「${query}」的原子记忆。` };
      return {
        content:
          `找到 ${hits.length} 条原子记忆（括号里是溯源，可用 memory_trace 展开）：\n` +
          hits.map((m) => `- ${m.id} ${m.text}（${m.client ?? "—"}${m.absorbed ? " · 已吸收" : ""}）`).join("\n"),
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
      const refs = traceMemory(id, dir);
      if (!refs) return { content: `没有找到 id 为 ${id} 的记忆。`, isError: true };
      if (refs.length === 0) {
        return {
          content: `记忆 ${id} 存在，但没有溯源信息（可能是手工写入的）。`,
        };
      }
      return {
        content:
          `记忆 ${id} 的出处：${fmtSources(refs)}\n` +
          "用 session_read 读对应会话的那段事件即可核对原文。",
      };
    },
  };

  // ─────────────────────── memory_write_l1：记一条事实 ───────────────────────

  const writeL1Tool: Tool = {
    name: "memory_write_l1",
    description:
      "记一条原子事实（一句话，上限 " +
      L1_TEXT_MAX_CHARS +
      " 字符）。默认写进**待审候选池**，approve=true 才进正式库。" +
      "适合记：预算数字、决策人、客户明确表态、踩过的坑。" +
      "不要记流水账，也不要记能从别处推出的事。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        text: { type: "string", description: "一句话事实（原子、可独立理解）" },
        role: { type: "string", description: "所属角色（sales / dev / ...）" },
        client: { type: "string", description: "所属客户" },
        tags: { type: "array", items: { type: "string" }, description: "标签，便于检索" },
        approve: { type: "boolean", description: "true = 直接进正式库（默认 false 进候选池）" },
      },
      required: ["text"],
    },
    async run(input): Promise<ToolOutcome> {
      const text = String(input.text ?? "").trim();
      if (!text) return { content: "错误：text 不能为空。", isError: true };
      const tags = Array.isArray(input.tags) ? (input.tags as unknown[]).map((t) => String(t)) : [];
      const entry = appendL1(
        {
          text,
          tags,
          ...(input.role ? { role: String(input.role) } : {}),
          ...(input.client ? { client: String(input.client) } : {}),
        },
        { approved: input.approve === true, dir },
      );
      if (!entry) return { content: "错误：写入失败（内容为空）。", isError: true };
      const where = input.approve === true ? "正式库" : "候选池（待审）";
      const note =
        input.approve === true
          ? ""
          : "\n提示：候选池不参与默认检索。确认这条准确后，可用 memory_write_l1 带 approve=true 再写一次。";
      return { content: `已记入 L1 ${where}：${entry.id}\n${entry.text}${note}` };
    },
  };

  // ─────────────────────── memory_write_l2：写一篇场景 ───────────────────────

  const writeL2Tool: Tool = {
    name: "memory_write_l2",
    description:
      "写/更新一篇 L2 场景记忆（按客户切：一个客户一个文件）。" +
      "用于把一段经历压成可复用的脉络：客户背景、谈到哪一步、关键决定、下一步。" +
      "同一 role+client 再写会覆盖旧正文（索引摘要同步更新）。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        role: { type: "string", description: "角色（sales / dev / ...）" },
        client: { type: "string", description: "客户名（同时会用于文件名，不能含路径分隔符）" },
        title: { type: "string", description: "这篇的标题（一句话说清是什么事）" },
        summary: { type: "string", description: "摘要（用于检索命中，1~2 句）" },
        content: { type: "string", description: "正文（Markdown，建议 500~3000 字）" },
        tags: { type: "array", items: { type: "string" }, description: "标签" },
      },
      required: ["role", "client", "title", "summary", "content"],
    },
    async run(input): Promise<ToolOutcome> {
      const role = String(input.role ?? "").trim();
      const client = String(input.client ?? "").trim();
      const title = String(input.title ?? "").trim();
      const summary = String(input.summary ?? "").trim();
      const content = String(input.content ?? "").trim();
      if (!role || !client || !title || !content) {
        return { content: "错误：role / client / title / content 都不能为空。", isError: true };
      }
      try {
        const meta = writeL2(
          {
            role,
            client,
            title,
            summary: summary || title,
            content,
            tags: Array.isArray(input.tags) ? (input.tags as unknown[]).map((t) => String(t)) : [],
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

  // ─────────────────────── memory_write_l3：身份画像（须用户批准） ───────────────────────

  const writeL3Tool: Tool = {
    name: "memory_write_l3",
    description:
      "写 L3 身份画像（团队级，或某个角色级）。**这是身份级写入：必须先征得用户明确同意**。" +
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

  const tools = [status, recall, read, search, trace, writeL1Tool, writeL2Tool, writeL3Tool];
  return tools;
}

/** 供装配层判断"记忆库有没有内容"时用（有内容才注入 L3 段、才注册工具）。 */
export function hasMemory(dir: string = MEMORY_DIR): boolean {
  const st = memoryStatus(dir);
  return st.teamL3Chars > 0 || st.roleL3.length > 0 || st.l2Count > 0 || st.l1Count > 0;
}

/** 供 preamble 装配时取 L3 文本。 */
export function memoryBlockFor(role: string | undefined, dir: string = MEMORY_DIR): string | undefined {
  return buildL3Block({ dir, ...(role ? { role } : {}) })?.text;
}

export { readL1 };
