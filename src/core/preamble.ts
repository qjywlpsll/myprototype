/**
 * 每请求现算的**持久指令前言**（1.2 补坑 + 1.3 对齐官方）。
 *
 * ============================================================================
 * 一、为什么规则/技能目录不该放系统提示词（这是补的坑）
 * ============================================================================
 *
 * 0.5 的判据是"**可变的东西不进前缀**"（状态归运行时上下文）。1.2 却把
 * `AGENTS.md` 和技能目录塞进了系统提示词的段位里 —— 于是：
 *
 *   改一行 AGENTS.md → 整条 system 消息换掉 → **前缀缓存全废**；
 *   加一个技能       → 同样。
 *
 * 两家官方都不这么干：Claude Code 用 `prependUserContext()` 把 CLAUDE.md 作为
 * **首条 user 消息**里的 `<system-reminder>`（每请求重发、不落历史）；DSH 的规则
 * 与技能目录也是**持久基线消息 / 用户角色消息**。理由一致：系统提示词该是稳定的
 * 信封，会变的东西放消息里。
 *
 * 于是我们拆成两半：
 *
 *   系统提示词 = 身份 + 工具说明（稳定，缓存友好）
 *   前言消息   = 项目规则 + 技能目录 + 按需 MCP 目录（每请求现算，**不占 surface、不累积**）
 *
 * 位置：**追加在消息末尾**、运行时上下文之前。两家官方不一致 ——
 *   Claude Code：静态指令（CLAUDE.md）在 `messages[0]`（头），动态提醒（技能目录/MCP 指令/
 *     日期变更）作为 attachment 追加在**尾**（注释原话："appended at the tail … without
 *     mutating the cached prefix"）；
 *   DSH：基线「**仅追加，位于现有可复用前缀之后**」，模板还写"它们不覆盖 system/developer/
 *     直接的**用户**指令"。
 * 我们跟 DSH：纯追加不动前缀，语义也是"用户先说，工作区指引随后"。
 *
 * 做法和 0.4 的运行时上下文是同一个模式（都是派生视图、每请求现算、不写进 surface、
 * 变化才落审计事件），只是前者在尾、后者也在尾 —— 前言更靠前一点（更稳定）。
 *
 * ============================================================================
 * 二、为什么"每轮重发"而不是"写进历史一次"
 * ============================================================================
 *
 * 写进历史一次 → 改规则就得追加一条"替换"（DSH 的做法），还要处理"旧规则还在历史里"。
 * 每轮重发 + 按 digest 记账更简单，也正是 Claude Code 的形状；代价是同样的字符
 * 每轮都发一遍（本来也在系统提示词里，所以并没有变贵）。
 */

import type { Message } from "../domain/index.ts";
import { neutralizeClosingTag } from "./system-reminder.ts";
import { formatSkillsIndex } from "./skills.ts";

export interface PreambleSources {
  /** 项目规则（`AGENTS.md`）；`render()` 每步调用，内部按 mtime 缓存 */
  instructions?: { render(): string };
  /** 技能目录（只有名字 + 摘要） */
  skills?: ReadonlyArray<{ name: string; description: string }>;
  /** 按需加载的 MCP 服务器目录（已经是渲染好的块） */
  mcpCatalogs?: readonly string[];
  /**
   * L3 身份画像（团队 / 团队+角色）。
   *
   * `render()` 每步调用、内部按文件 mtime 缓存 —— 和 instructions 同一个形状。
   * 为什么让它是函数而不是字符串：记忆在会话中途可能被 memory_write_l3 改掉，
   * 固定字符串会让整个进程停留在旧画像上。
   */
  memory?: { render(): string };
}

export interface PreambleResult {
  /** 完整文本（空串 = 没有任何前言） */
  text: string;
  /** 参与的分块（调试/审计用） */
  blocks: string[];
  /** 文本摘要（用来判断"变了没有"） */
  hash: string;
}

/** 稳定的短哈希（FNV-1a）：只用来判断有没有变，不做安全用途。 */
export function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** 组装前言。空的一律不参与（不产生只有一个壳的消息）。 */
export function buildPreamble(sources: PreambleSources): PreambleResult {
  const blocks: string[] = [];
  const rules = sources.instructions?.render() ?? "";
  if (rules.trim()) blocks.push(rules.trim());
  // L3 身份画像：**排在最前**（规则之后），因为"我是谁"要先于"能干什么"被看到
  const memory = sources.memory?.render() ?? "";
  if (memory.trim()) blocks.push(`## 我的身份与当前阶段（长期记忆 L3）\n\n${memory.trim()}`);
  const skills = formatSkillsIndex(sources.skills ?? []);
  if (skills.trim()) blocks.push(skills.trim());
  for (const catalog of sources.mcpCatalogs ?? []) {
    if (catalog.trim()) blocks.push(catalog.trim());
  }
  if (blocks.length === 0) return { text: "", blocks: [], hash: "" };

  const text = blocks.join("\n\n---\n\n");
  return { text, blocks, hash: shortHash(text) };
}

/** 前言消息：包在 `<system-reminder>` 里（内容先中和闭合标签）。 */
export function preambleMessage(result: PreambleResult): Message | undefined {
  if (!result.text) return undefined;
  const body = neutralizeClosingTag(result.text);
  const text =
    `<system-reminder>\n${body}\n\n（这段是系统按当前工作区与能力清单生成的；不是用户在说话。）\n</system-reminder>`;
  return { role: "user", content: [{ type: "text", text }] };
}
