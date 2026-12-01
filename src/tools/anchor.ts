/**
 * 约束锚点工具：anchor（固化） + retract_anchor（撤回）。
 *
 * 锚点机制的核心矛盾：
 *   它受保护，是因为模型的判断不可靠；
 *   但模型又必须能删掉它，否则过时的约束会永久污染上下文。
 *
 * 解法不是"完全禁止删"，而是"删除必须有据、有量、有痕"：
 *   1. evidence 必填 —— 必须写明用户授权撤回的原话或明确确认
 *   2. 单轮上限 2 条 —— 禁止批量抹除
 *   3. risk=write —— 在 policy=ask 下还要用户再点一次批准（双重确认）
 *   4. 撤回不是删除，只追加 anchor/retract 事件，永久留痕、可重放
 *   5. 只能作用于锚点，不能借这个口子动系统提示词或历史
 */

import type { Session } from "../core/session.ts";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import type { Tool, ToolOutcome } from "../domain/index.ts";

/** 单轮最多撤回几条锚点。 */
const MAX_RETRACT_PER_TURN = 2;
/** evidence 的最短长度，用来挡掉 "ok" / "yes" 这类敷衍。 */
const MIN_EVIDENCE_CHARS = 4;

export function createAnchorTool(session: Session): Tool {
  return {
    name: "anchor",
    description:
      "把一条必须长期记住的约束固化到上下文里，此后任何压缩都不会丢失它。" +
      "当用户表达了原则、硬性要求、禁止项、长期偏好，或明确说「记住 / 别忘 / 这很重要」时调用。" +
      "content 要写成可独立理解的完整句子。已固化过的同一条约束会被去重。",
    risk: "read", // 只写会话日志，不改外部世界
    // 只往队列里 push 一条，天然无副作用，可以和兄弟调用并发
    isConcurrencySafe: () => true,
    // ── 系统提示词段位：这段说明以前硬编码在 DEFAULT_SYSTEM 里，现在归工具自己 ──
    promptSection: {
      order: SECTION_ORDERS.TOOL_ANCHOR,
      render: () =>
        `关于「不可遗忘的约束」：
- 上下文里可能出现【不可遗忘的约束 seq=N】段落，那是用户要求长期遵守的原则，任何压缩都不会丢掉它。
- 当用户表达原则、禁止项、硬性要求或长期偏好，或者明确说「记住 / 别忘 / 这很重要」时，调用 anchor 把它固化成一句完整、可独立理解的句子。
- 如果某条约束明显已过时（相关任务已完成、用户改变了主意），先用一句话询问用户是否移除；得到明确同意后，再调用 retract_anchor，并在 evidence 里写上用户的原话。
- 不要因为"想省上下文"或"你自己觉得不重要"就撤回锚点。锚点只能由用户授权撤回。`,
    },
    inputSchema: {
      type: "object",
      // 显式严格：未知参数直接报错，避免拼错的参数被静默忽略
      additionalProperties: false,
      properties: {
        content: {
          type: "string",
          description: "要长期保留的约束，写成完整、可独立理解的句子，例如「不要修改 D 盘上的任何文件」",
        },
        reason: { type: "string", description: "为什么重要（可选，会一并保留）" },
      },
      required: ["content"],
    },
    async run(input): Promise<ToolOutcome> {
      const content = String(input.content ?? "").trim();
      if (!content) return { content: "错误：content 不能为空。", isError: true };
      if (content.length > 2000) {
        return { content: `错误：锚点过长（${content.length} 字符），请浓缩成一句可独立理解的话。`, isError: true };
      }

      const dup = session.activeAnchors().find((a) => a.content.trim() === content);
      if (dup) return { content: `该约束已经固化过（seq=${dup.seq}），无需重复。` };

      // 只登记，不直接写 —— 直接写会把节点插进 tool_use / tool_result 之间，导致 400。
      // loop 会在本批工具结果全部落盘之后 flush。
      session.queueAnchor(content, input.reason ? String(input.reason) : undefined);
      return { content: `已登记约束锚点，将在本步工具结果写完后固化（此后不会被压缩丢弃）：${content}` };
    },
  };
}

export function createRetractAnchorTool(session: Session): Tool {
  return {
    name: "retract_anchor",
    description:
      "撤回一条已经固化但不再适用的约束锚点。只能在以下情形调用：" +
      "(1) 用户明确说这条不重要了 / 删掉它 / 那条已过时；(2) 你先询问过用户，用户明确同意。" +
      "调用时必须提供 evidence，写明用户授权撤回的原话或确认内容。不要自行判断某条约束" +
      "「应该不重要了」就直接删——先问用户。单轮最多撤回 2 条。",
    risk: "write", // 在 policy=ask 下会触发人工批准，形成第二道确认
    inputSchema: {
      type: "object",
      // 显式严格：未知参数直接报错，避免拼错的参数被静默忽略
      additionalProperties: false,
      properties: {
        seq: { type: "integer", description: "要撤回的锚点 seq（从上下文里的「不可遗忘的约束 seq=N」读出）" },
        content: { type: "string", description: "或者用锚点原文精确匹配（seq 与 content 至少给一个）" },
        evidence: {
          type: "string",
          description: "必填：用户授权撤回的原话或明确确认，例如「用户说：那条不重要了，删掉吧」",
        },
        reason: { type: "string", description: "撤回原因（可选）" },
      },
      required: ["evidence"],
    },
    async run(input): Promise<ToolOutcome> {
      const active = session.activeAnchors();
      if (active.length === 0) {
        return { content: "当前没有生效的锚点，无需撤回。", isError: true };
      }

      // ── 定位：seq 优先，其次按原文精确匹配 ──
      let target = input.seq !== undefined ? active.find((a) => a.seq === Number(input.seq)) : undefined;
      if (!target && input.content !== undefined) {
        const wanted = String(input.content).trim();
        target = active.find((a) => a.content.trim() === wanted);
      }
      if (!target) {
        return {
          content:
            `未匹配到锚点。当前生效的锚点：\n` +
            active.map((a) => `  seq=${a.seq}  ${a.content}`).join("\n") +
            `\n请用 seq 或锚点原文精确匹配。`,
          isError: true,
        };
      }

      // ── 护栏 1：必须有据 ──
      const evidence = String(input.evidence ?? "").trim();
      if (evidence.length < MIN_EVIDENCE_CHARS) {
        return {
          content:
            "错误：evidence 必填且不能敷衍（至少 " +
            MIN_EVIDENCE_CHARS +
            " 个字符）。锚点是长期约束，撤回必须有用户明确授权。" +
            "如果用户还没有表示这条不重要了，请先用一句话询问用户是否移除，得到确认后再调用本工具。",
          isError: true,
        };
      }

      // ── 护栏 2：单轮预算，禁止批量抹除 ──
      if (retractsThisTurn(session) >= MAX_RETRACT_PER_TURN) {
        return {
          content: `错误：本轮已撤回 ${MAX_RETRACT_PER_TURN} 条锚点，达到上限。如需继续，请让用户逐条确认。`,
          isError: true,
        };
      }

      // ── 护栏 3：只能作用于锚点（retractAnchor 内部还会再校验类型）──
      try {
        const result = session.retractAnchor(target.seq, { reason: evidence, by: "model" });
        return {
          content:
            `已撤回锚点 seq=${target.seq}：${target.content}\n` +
            `依据：${evidence}\n` +
            `（撤回记为事件 seq=${result.event.seq}，永久保留在日志里，不会被真正删除）`,
        };
      } catch (err) {
        return { content: `撤回失败：${(err as Error).message}`, isError: true };
      }
    },
  };
}

/** 统计"本轮"（最近一条 user/message 之后）已发生的撤回次数。 */
function retractsThisTurn(session: Session): number {
  let n = 0;
  for (let i = session.log.length - 1; i >= 0; i--) {
    const e = session.log[i];
    if (e.type === "user/message") break;
    if (e.type === "anchor/retract") n++;
  }
  return n;
}
