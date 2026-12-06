/**
 * 员工角色与命名。
 *
 * 角色 = 现有 `presets.ts` 的三元组（工具白名单 + 角色提示词 + 步数预算），不新增机制。
 * 这里只负责两件小事：
 *   1. 把角色 key 翻译成中文显示名（UI/提示词用）；
 *   2. 把中文显示名转成 ASCII slug（路径/记忆/agent 名必须是 ASCII 小写）。
 */

import { PRESET_NAMES, resolvePreset } from "../subagent/presets.ts";

const ROLE_LABELS: Record<string, string> = {
  general: "通用",
  explore: "检索",
  plan: "规划",
  research: "研究员",
  sales: "销售",
  dev: "开发",
  verifier: "验收",
};

export function roleLabelOf(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

export function knownRoles(): string[] {
  return PRESET_NAMES;
}

/** 校验角色名：未知角色要在雇佣时立刻拒绝，而不是建出一个没有工具面的员工。 */
export function resolveEmployeeRole(role: string | undefined): { role: string; label: string; guidance: string } {
  const preset = resolvePreset(role);
  return { role: preset.name, label: roleLabelOf(preset.name), guidance: preset.guidance };
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * 生成内部 slug：ASCII 名直接用；中文/非法字符退化成 `staff-N`。
 * 必须唯一（调用方传现有 id 列表），因为 slug 同时是记忆 role、agent 名、子代理名前缀。
 */
export function makeSlug(name: string, existing: readonly string[]): string {
  const taken = new Set(existing.map((x) => x.toLowerCase()));
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  if (base && SLUG_RE.test(base) && !taken.has(base)) return base;
  for (let i = 1; i < 10_000; i++) {
    const candidate = `staff-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("员工数量过多，无法生成唯一内部 id");
}
