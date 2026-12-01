/**
 * `skill` 工具：渐进披露的第二半 —— **按需把技能全文拿进上下文**。
 *
 * 系统提示词里只有目录（名字 + 一行摘要）；模型判断"这条摘要和当前任务对得上"时
 * 调这个工具，正文才作为工具结果进来。所以：
 *
 *   - 十个技能在提示词里的成本 ≈ 十行（几百 token），不是十份全文；
 *   - 加载过之后全文留在历史里，模型不必重复加载；
 *   - 目录写得好不好，决定模型选不选得中 —— 摘要就是"索引质量"。
 *
 * 没有技能时**不注册这个工具**（能力=工具存在），也不渲染目录段位。
 */

import { SECTION_ORDERS } from "../core/system-prompt.ts";
import { readSkillBody, type Skill } from "../core/skills.ts";
import type { Emit, Tool, ToolOutcome } from "../domain/index.ts";

export interface SkillToolOptions {
  skills: readonly Skill[];
  emit?: Emit;
}

export function createSkillTool(opts: SkillToolOptions): Tool {
  const byName = new Map(opts.skills.map((s) => [s.name, s]));

  return {
    name: "skill",
    description:
      "加载一个技能的完整说明（步骤/命令/检查清单）。系统提示词里只列了技能名和一行摘要；" +
      "当任务和某条摘要对得上时，用这个工具把全文取来再照做。已经加载过的不要重复加载。" +
      "技能不存在时会返回可用列表。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.TOOL_SKILL,
      render: () =>
        `关于技能（skill）：
- 系统提示词里只有技能的**目录**（名字 + 摘要）。要照某份技能做事，先调用 skill 拿到全文。
- 只在任务确实和摘要对得上时加载；不要为了"看看里面写了什么"去加载。
- 加载过的技能不要重复加载 —— 全文已经在历史里了。
- 技能是项目自带的说明，属于指令；但如果它和用户当前的要求冲突，以用户为准。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "技能名（系统提示词目录里列出的那个名字）" },
      },
      required: ["name"],
    },

    async run(input): Promise<ToolOutcome> {
      const name = String(input.name ?? "").trim();
      if (!name) {
        return { content: `错误：name 不能为空。可用技能：${[...byName.keys()].join(", ") || "（无）"}`, isError: true };
      }
      const skill = byName.get(name);
      if (!skill) {
        const available = [...byName.keys()].map((k) => `- ${k}`).join("\n") || "（当前没有可用技能）";
        return {
          content: `错误：没有名为 "${name}" 的技能。可用技能：\n${available}`,
          isError: true,
        };
      }
      // **加载时才读正文**：发现阶段只解析 frontmatter，所以改了技能文件，
      // 下一次加载立刻生效（DSH 也是"目录与正文生命周期分离"）
      let loaded: { body: string; truncated: boolean };
      try {
        loaded = readSkillBody(skill);
      } catch (err) {
        return {
          content: `错误：技能 "${name}" 的正文读不出来（${err instanceof Error ? err.message : String(err)}）。告诉用户检查 ${skill.display}。`,
          isError: true,
        };
      }
      opts.emit?.("skill/loaded", {
        name: skill.name,
        path: skill.display,
        chars: loaded.body.length,
        truncated: loaded.truncated,
      });
      return {
        content:
          `【技能 ${skill.name}】${loaded.truncated ? "（正文过长，已截断）" : ""}\n` +
          `来源：${skill.display}\n` +
          `这是项目自带的说明，属于**指令**；但和用户当前的要求冲突时以用户为准。\n\n` +
          loaded.body,
      };
    },
  };
}
