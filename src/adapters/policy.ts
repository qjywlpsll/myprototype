/**
 * 工具执行策略。
 *
 * 四档 + 一个路径围栏。围栏采用 **Claude 的"规则决定问不问"** 形状：
 *
 *   readonly → 越界直接拒绝
 *   ask      → 越界转成一次人工审批（并带上命中路径，好让用户按目录授权）
 *   allow    → 越界放行（用户已经明确选了全放行）
 *   trust    → 完全信任：不挂围栏、不审批；并且由 loop 把**沙箱**抬到 danger-full-access
 *
 * 为什么不学 DSH 的"申请提权"：
 * DSH 要求模型主动带 `sandbox_permissions` + justification 重新申请，那是沙箱轮的设计；
 * 我们这一轮先把"能不能被人工授权"打通，等沙箱落地再换成模式阶梯。
 *
 * `trust` 与 `allow` 的差别只在沙箱：两者都不弹审批、都能碰工作区外的路径，
 * 但 `allow` 仍受部署的沙箱模式约束（越界写要走逐次升权），`trust` 直接把沙箱放开。
 */

import fs from "node:fs";
import path from "node:path";
import { normalizePolicyName } from "../core/policy-modes.ts";
import { isWithin, realish } from "../core/sandbox.ts";
import type { ApprovalScope, Policy, PolicyDecision, PolicyInput } from "../domain/index.ts";

export type EscapeAction = "deny" | "ask" | "allow";

export const allowAll: Policy = () => ({ action: "allow", reason: "policy:allow" });

/**
 * 完全信任：所有调用直接放行，且**不挂路径围栏**。
 *
 * 与 `allow` 的区别在沙箱层（见 `core/sandbox.ts` 的 `sandboxModeForPolicy`）：
 * trust 会让生效模式恒为 danger-full-access，因此写文件不再需要逐次申请升权。
 * 这一档只由用户显式选择生效，默认仍是 `ask`。
 */
export const trustAll: Policy = () => ({
  action: "allow",
  reason: "policy:trust（完全信任：不审批、无路径围栏、本机全盘读写）",
});

export const readOnly: Policy = ({ tool }) =>
  tool?.risk === "read"
    ? { action: "allow", reason: "policy:readonly" }
    : { action: "deny", reason: `只读策略拒绝 risk=${tool?.risk ?? "unknown"} 的操作` };

/**
 * 只读 + **联网只读**。
 *
 * `net` 单独一档的意义就在这里：它不改变本地状态（读写磁盘、执行命令才是），
 * 所以"只读"档可以放行它。防御不靠这一档，而靠三处：
 * 抓取服务自身拒绝私有/本机地址、只能抓"会话里出现过的 URL"、以及外部内容一律当数据。
 */
export const readOnlyNet: Policy = ({ tool }) =>
  tool?.risk === "read" || tool?.risk === "net"
    ? { action: "allow", reason: "policy:readonly（本地只读 + 联网只读）" }
    : { action: "deny", reason: `只读策略拒绝 risk=${tool?.risk ?? "unknown"} 的操作` };

/**
 * 一次联网审批可以按什么粒度"记住"。
 *
 * 有 `url` 就按**域名**（域名可枚举，URL 不可枚举 —— 和"记住目录"同一个判据）；
 * 没有 `url`（搜索）就按工具，一次批准管本会话。
 */
export function scopeForNet(toolName: string, input: Record<string, unknown>): ApprovalScope {
  const raw = input.url ?? input.href;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const host = new URL(raw.trim()).hostname.toLowerCase();
      return { key: `net:host:${host}`, label: `允许 ${host}（本会话）`, persistent: false };
    } catch {
      /* 坏 URL 不在这里拦，交给工具层给出更准确的错误 */
    }
  }
  return { key: `net:tool:${toolName}`, label: "允许联网（本会话）", persistent: false };
}

/** 给 risk=net 的 `ask` 决策补上记住范围；别的风险原样透传。 */
function scopeNet(inner: Policy): Policy {
  return (p) => {
    const base = inner(p);
    const decorate = (d: PolicyDecision): PolicyDecision =>
      p.tool?.risk === "net" && d.action === "ask"
        ? { ...d, rememberScope: d.rememberScope ?? scopeForNet(p.tool.name, p.input) }
        : d;
    return base instanceof Promise ? base.then(decorate) : decorate(base);
  };
}

export const askForWrites: Policy = ({ tool }) =>
  tool?.risk === "read"
    ? { action: "allow", reason: "policy:ask-writes" }
    : { action: "ask", reason: `需要确认：${tool?.risk ?? "unknown"} 操作` };

const DEFAULT_PATH_KEYS = ["path", "file", "filepath", "dir", "cwd"];

/**
 * 路径围栏。
 *
 * 命中越界时按 `onEscape` 决定：deny / ask / allow。
 * ask 与 deny 都会带上 `escapePath`（绝对路径），审批卡据此提供"允许该目录"。
 */
export function confinePaths(
  baseCwd: string,
  inner: Policy,
  opts: { onEscape?: EscapeAction; keys?: string[] } = {},
): Policy {
  const root = realish(path.resolve(baseCwd));
  const keys = opts.keys ?? DEFAULT_PATH_KEYS;
  const onEscape: EscapeAction = opts.onEscape ?? "deny";

  return (p: PolicyInput): PolicyDecision | Promise<PolicyDecision> => {
    for (const k of keys) {
      const v = p.input[k];
      if (typeof v !== "string" || v.length === 0) continue;

      // 用 realish（会解析工作区内的目录联接/软链，且对"尚未创建的文件"
      // 解析最近存在祖先）：纯词法的 path.relative 会被 `ws\esc -> 外部` 骗过。
      const abs = realish(path.resolve(root, v));
      const escaped = !isWithin(root, abs);
      if (!escaped) continue;

      if (onEscape === "allow") return inner(p);
      if (onEscape === "ask") {
        return {
          action: "ask",
          reason: `路径越界：${abs} 不在工作目录 ${root} 之内`,
          escapePath: abs,
        };
      }
      return {
        action: "deny",
        reason:
          `路径越界：${abs} 不在工作目录 ${root} 之内。` +
          `请改用工作目录内的路径；如果确实需要访问外部路径，请让用户用 --cwd 指定工作目录，或改用 ask 策略以便逐次授权。`,
        escapePath: abs,
      };
    }
    return inner(p);
  };
}

export function policyByName(name: string, cwd: string): Policy {
  switch (normalizePolicyName(name)) {
    case "readonly":
      return confinePaths(cwd, readOnlyNet, { onEscape: "deny" });
    case "ask":
      return confinePaths(cwd, scopeNet(askForWrites), { onEscape: "ask" });
    case "trust":
      // 完全信任：连围栏都不挂 —— 本机任意路径都放行（沙箱同步放开，见 core/sandbox.ts）
      return trustAll;
    case "allow":
      return confinePaths(cwd, allowAll, { onEscape: "allow" });
    default:
      // **不认识的策略名绝不能落到"全放行且无围栏"**：那是拼写错误 = 一次静默提权。
      // 入口（CLI/Web/staff 装配）都已校验过名字，这里只是最后一道兜底：fail-closed。
      return confinePaths(cwd, readOnlyNet, { onEscape: "deny" });
  }
}

/**
 * 把"记住的目录"判定收敛到一处：
 * 目标路径是否落在某个已授权目录之内。
 */
export function isWithinRememberedDir(target: string, remembered: readonly string[]): boolean {
  const abs = realish(path.resolve(target));
  return remembered.some((dir) => isWithin(realish(path.resolve(dir)), abs));
}

/**
 * 一个越界路径应该按哪个目录记。
 * 文件 → 它的父目录；目录 → 它自己。
 */
export function rememberRootFor(target: string): string {
  const abs = realish(path.resolve(target));
  try {
    return fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
  } catch {
    return path.dirname(abs);
  }
}
