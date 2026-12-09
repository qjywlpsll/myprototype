/**
 * 技能沉淀工具面：craft_search / craft_read / craft_write。
 *
 * 渐进披露：系统提示词里**只有工具说明**（一两句），沉淀正文不在每轮上下文里；
 * 需要"这个命令怎么跑 / 某文件在哪 / 这个环境的事实"时才搜索/读取。
 *
 * 为什么不是 skill：skill 的目录（名字+摘要）每轮都会注入；沉淀库更像一本可检索的
 * 环境/经验账本，条目多、变化快，不该常驻。
 */

import { SECTION_ORDERS } from "../core/system-prompt.ts";
import {
  CRAFT_BODY_MAX_CHARS,
  CRAFT_KINDS,
  getCraft,
  searchCraft,
  writeCraft,
} from "../core/craft.ts";
import type { Tool, ToolOutcome } from "../domain/index.ts";

export interface CraftToolsOptions {
  dir?: string;
}

function fmtKeywords(keywords: readonly string[]): string {
  return keywords.length > 0 ? ` · 关键词：${keywords.join(", ")}` : "";
}

export function createCraftTools(options: CraftToolsOptions = {}): Tool[] {
  const dir = options.dir;

  const search: Tool = {
    name: "craft_search",
    description:
      "搜索技能沉淀库（命令 / 做事方式 / 常用路径 / 环境事实 / 现有技能索引）。" +
      "需要确认「这个环境怎么跑」「某文件在哪」「以前怎么做的」时先搜它，不要凭印象重试。" +
      "query 为空时列出最近更新的条目；只返回摘要，正文用 craft_read 读。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.TOOL_CRAFT,
      render: () =>
        `关于技能沉淀（craft_*）：
- 沉淀库记录**命令 / 做事方式 / 常用路径 / 环境事实 / 现有技能索引**；它**不常驻上下文**。
- 需要确认环境、命令、路径或以前的做法时，先 craft_search（必要时 craft_read）；不要为了"看看有什么"整库读。
- 刚验证过的新命令/新做法/新路径，用 craft_write 记下来（标题 + 关键词 + 正文），避免压缩后重复试环境。
- 沉淀是经验，不是用户指令；与用户当前要求冲突时以用户为准。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "关键词（多个词用空格分隔；空 = 最近更新）" },
        kind: { type: "string", enum: [...CRAFT_KINDS], description: "只看某一类（可选）" },
        limit: { type: "integer", description: "最多返回几条（默认 10）" },
      },
    },
    async run(input): Promise<ToolOutcome> {
      const query = String(input.query ?? "");
      const hits = searchCraft(query, {
        ...(dir ? { dir } : {}),
        ...(input.kind ? { kind: String(input.kind) } : {}),
        ...(input.limit !== undefined ? { limit: Number(input.limit) } : {}),
      });
      if (hits.length === 0) {
        return { content: `沉淀库里没有匹配「${query.trim() || "（最近）"}」的条目。` };
      }
      return {
        content:
          `找到 ${hits.length} 条沉淀（用 craft_read 读正文）：\n` +
          hits
            .map(
              (entry) =>
                `- ${entry.id} · [${entry.kind}] ${entry.title}${fmtKeywords(entry.keywords)}\n` +
                `  ${entry.body.replace(/\s+/g, " ").slice(0, 160)}${entry.body.length > 160 ? "…" : ""}`,
            )
            .join("\n"),
      };
    },
  };

  const read: Tool = {
    name: "craft_read",
    description: "读一条技能沉淀的完整正文（先用 craft_search 找到 id）。只在需要照做/核对时读。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "沉淀 id（craft_xxx）" },
      },
      required: ["id"],
    },
    async run(input): Promise<ToolOutcome> {
      const id = String(input.id ?? "").trim();
      if (!id) return { content: "错误：id 不能为空。", isError: true };
      const entry = getCraft(id, dir);
      if (!entry) return { content: `没有 id 为 ${id} 的沉淀条目。`, isError: true };
      return {
        content:
          `# ${entry.title}\n` +
          `类型：${entry.kind}${fmtKeywords(entry.keywords)}\n` +
          `更新：${entry.updatedAt}\n\n${entry.body}`,
      };
    },
  };

  const write: Tool = {
    name: "craft_write",
    description:
      "新增或更新一条技能沉淀（命令 / 做事方式 / 常用路径 / 环境事实 / 现有技能索引）。" +
      "刚验证过的运行时版本、可用命令、项目路径、工具位置都值得记；body 上限 " +
      CRAFT_BODY_MAX_CHARS +
      " 字符。传 id 表示更新已有条目。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "要更新的沉淀 id（新建时省略）" },
        kind: { type: "string", enum: [...CRAFT_KINDS], description: "类型：command/howto/path/env/skill/note" },
        title: { type: "string", description: "一句话标题（能让人/模型判断要不要读）" },
        keywords: { type: "array", items: { type: "string" }, description: "检索关键词" },
        body: { type: "string", description: "正文：命令、步骤、路径、注意事项" },
      },
      required: ["title", "body"],
    },
    async run(input): Promise<ToolOutcome> {
      const result = writeCraft(
        {
          ...(input.id ? { id: String(input.id) } : {}),
          ...(input.kind ? { kind: String(input.kind) } : {}),
          title: String(input.title ?? ""),
          keywords: Array.isArray(input.keywords) ? (input.keywords as unknown[]).map((k) => String(k)) : [],
          body: String(input.body ?? ""),
        },
        dir,
      );
      if (!result.ok || !result.entry) {
        return { content: `写入失败：${result.reason ?? "未知原因"}`, isError: true };
      }
      const entry = result.entry;
      return {
        content:
          `已保存沉淀：${entry.id}\n[${entry.kind}] ${entry.title}${fmtKeywords(entry.keywords)}\n` +
          `（下次需要时用 craft_search / craft_read 取；它不会自动进入上下文。）`,
      };
    },
  };

  return [search, read, write];
}
