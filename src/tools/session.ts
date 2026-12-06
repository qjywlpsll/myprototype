/**
 * session_list / session_search / session_read（阶段 2 · 2.5）。
 *
 * 对齐 DSH：只读、分页/有界、结果与模型看到的历史一致；不恢复会话、不污染当前上下文。
 * 差异：我们的搜索是子串扫描（无 FTS 索引/排名），且没有 filter/trace/记忆文件。
 */

import { SECTION_ORDERS } from "../core/system-prompt.ts";
import { listSessions, readSession, searchSessions } from "../core/session-query.ts";
import type { Tool, ToolOutcome } from "../domain/index.ts";

export interface SessionToolsOptions {
  /** 会话目录（默认 SESSIONS_DIR，由装配层传入） */
  dir: string;
  /**
   * 会话可见范围（长期员工只传自己的会话 id）。
   *
   * 不传 = 根 agent，能看到全部历史会话。传了以后：
   * - session_list 只列这些会话；
   * - session_search 只在这些会话里搜；
   * - session_read 读别的会话直接拒绝。
   * 员工"只能看自己的会话"是**工具层强制**，不靠提示词自觉。
   */
  allowSessionIds?: readonly string[];
}

export function createSessionTools(options: SessionToolsOptions): Tool[] {
  const allowed = options.allowSessionIds ? new Set(options.allowSessionIds) : undefined;
  const isAllowed = (id: string): boolean => (allowed ? allowed.has(id) : true);

  const list: Tool = {
    name: "session_list",
    description:
      "列出过去的会话（最新在前）：id、模型、更新时间、事件数、首条用户消息预览。" +
      "只在用户问「之前的会话 / 上次 / 历史」时用；不要拿它代替当前对话的上下文。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", description: "最多返回多少条（默认 20，最多 100）" },
      },
    },
    async run(input): Promise<ToolOutcome> {
      const rows = listSessions(options.dir, { limit: allowed ? 100 : Math.min(100, Math.max(1, Number(input.limit ?? 20))) })
        .filter((row) => isAllowed(row.id));
      if (rows.length === 0) {
        return { content: allowed ? "你还没有自己的历史会话。" : "还没有历史会话（sessions/ 目录为空）。" };
      }
      return {
        content: rows
          .slice(0, Math.min(100, Math.max(1, Number(input.limit ?? 20))))
          .map((row) => `- ${row.id} · ${row.model} · ${row.updatedAt} · ${row.events} 条事件 · ${row.preview}`)
          .join("\n"),
      };
    },
  };

  const search: Tool = {
    name: "session_search",
    description:
      "在**过去会话**里搜文本（不区分大小写，子串匹配）：返回 sessionId + seq + 片段。" +
      "用于回答「上次那个问题怎么解决的 / 之前哪次会话里提过 X」；**自动排除当前会话**（避免搜到自己这次的提问）；搜不到就直说，不要编。" +
      "结果只是引用；需要上下文时再用 session_read 读附近事件。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.TOOL_SESSION,
      render: () =>
        allowed
          ? `关于自己的工作记录（session_list / session_search / session_read，仅限你自己的会话）：
- 你只能查看**自己的**历史会话；别人的会话不可见（这是工具层限制）。
- 记不清之前做过什么时，用 session_search 搜自己的工作记录，再用 session_read 读附近事件。
- 历史是只读数据：不要把旧结论当成当前事实；引用时给出 sessionId:seq。`
          : `关于历史会话检索（session_list / session_search / session_read）：
- 只有用户明确提到「之前 / 上次 / 历史会话 / 我们以前」时才用；当前任务不需要翻历史。
- 先 session_search 找命中；需要上下文再 session_read（按 sessionId + seq 附近读，有界）。
- 历史是**只读数据**：不要把旧结论当成当前事实，引用时给出 sessionId:seq 方便核对。
- 搜不到就说没找到，不要编造「上次我们……」；搜索是子串扫描，换个关键词可以再试一次。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "要搜的文本（不区分大小写，子串匹配）" },
        session_id: { type: "string", description: "只在这个会话里搜（可选）" },
        limit: { type: "integer", description: "最多返回多少条命中（默认 20，最多 50）" },
      },
      required: ["query"],
    },
    async run(input, ctx): Promise<ToolOutcome> {
      const query = String(input.query ?? "").trim();
      if (!query) return { content: "错误：query 不能为空。", isError: true };
      const maxHits = Math.min(50, Math.max(1, Number(input.limit ?? 20)));
      const requested = input.session_id ? String(input.session_id) : "";
      if (requested && !isAllowed(requested)) {
        return { content: "错误：你只能搜索自己的会话。", isError: true };
      }
      // 员工：只在自己的会话里搜（逐个会话搜完合并）；根 agent：照旧全库搜。
      const scopeIds = requested ? [requested] : allowed ? [...allowed] : undefined;
      const hits = scopeIds
        ? scopeIds
            .flatMap((id) =>
              searchSessions(options.dir, {
                query,
                sessionId: id,
                ...(ctx?.sessionId === id ? { excludeSessionId: id } : {}),
                maxHits,
              }),
            )
            .slice(0, maxHits)
        : searchSessions(options.dir, {
            query,
            // 排除**当前会话**：否则会搜到自己这一问 + 刚才的搜索结果，形成自我命中死循环。
            ...(ctx?.sessionId ? { excludeSessionId: ctx.sessionId } : {}),
            maxHits,
          });
      if (hits.length === 0) return { content: `没有找到包含「${query}」的历史记录。` };
      return {
        content: hits
          .map((hit) => `- ${hit.sessionId}@${hit.seq} [${hit.type}] ${hit.snippet}`)
          .join("\n"),
      };
    },
  };

  const read: Tool = {
    name: "session_read",
    description:
      "读某个历史会话的一段事件（消息/工具结果/状态事件），默认最后 60 条、上限 200 条；" +
      "配合 session_search 的 sessionId+seq 用，读之前先确认真的需要。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        session_id: { type: "string", description: "会话 id（session_list / session_search 里的）" },
        from_seq: { type: "integer", description: "起始事件序号（默认取末尾一段）" },
        to_seq: { type: "integer", description: "结束事件序号（含）" },
        limit: { type: "integer", description: "最多读多少条事件（默认 60，最多 200）" },
      },
      required: ["session_id"],
    },
    async run(input): Promise<ToolOutcome> {
      const sessionId = String(input.session_id ?? "").trim();
      if (!sessionId) return { content: "错误：session_id 不能为空。", isError: true };
      if (!isAllowed(sessionId)) {
        return { content: "错误：你只能读自己的会话。", isError: true };
      }
      try {
        const result = readSession(options.dir, {
          sessionId,
          ...(input.from_seq !== undefined ? { fromSeq: Number(input.from_seq) } : {}),
          ...(input.to_seq !== undefined ? { toSeq: Number(input.to_seq) } : {}),
          ...(input.limit !== undefined ? { limit: Number(input.limit) } : {}),
        });
        if (result.lines.length === 0) return { content: `会话 ${sessionId} 在这个范围内没有可读事件（共 ${result.total} 条）。` };
        return {
          content:
            `# ${sessionId}（共 ${result.total} 条事件，显示 ${result.lines.length} 条）\n` +
            result.lines.map((line) => `[${line.seq}] ${line.type}: ${line.text}`).join("\n"),
        };
      } catch (err) {
        return { content: `错误：${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };

  return [list, search, read];
}
