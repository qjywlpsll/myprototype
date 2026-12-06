/**
 * 沙箱（阶段 3）：**模式阶梯 + 逐调用提权**，对齐 DSH 的 `sandbox/sandbox`。
 *
 * ============================================================================
 * 一、官方事实（读源码结论）
 * ============================================================================
 *
 * DSH：
 *   - 三模式 read-only / workspace-write / danger-full-access，默认 **read-only**；
 *   - `sandbox-policy` 单点拥有：workspaceRoot（会话 cwd）、additionalWritableRoots、
 *     每会话模式可切换并**写进会话日志**（回放跨重启保留），有效策略进模型运行时上下文；
 *   - `escalation.ts`：`sandbox_permissions` + `justification` 必须成对；目标必须**严格更宽**；
 *     4 个稳定错误码；拒绝时给 `[sandbox: file access denied under <mode> mode]` +
 *     同轮升权提示；**先审批后执行**，一次性；
 *   - 平台后端：Linux bwrap/Landlock、macOS Seatbelt、Windows 受限令牌+ACL（**需 koffi FFI**）；
 *     没有 runner 就 `SANDBOX_UNAVAILABLE`，**绝不无隔离地跑**；
 *   - shell 沙箱只约束**文件效果**，网络不管；read-only 仍允许写 /dev/null。
 *
 * Claude Code：沙箱只在 macOS/Linux/WSL2 支持，**原生 Windows 不提供**；
 * 配置是文件/网络 allowlist + 每命令开关 + `dangerouslyDisableSandbox`（策略可禁）。
 *
 * ============================================================================
 * 二、我们的取舍（用户决策：不做 koffi FFI）
 * ============================================================================
 *   - 协议/策略层**逐字对齐 DSH**（模式、CAS 风格、提权字段、错误码、marker/hint、fail-closed）；
 *   - 平台后端：Linux 探测 bwrap、macOS 探测 sandbox-exec；**Windows 没有零依赖后端** →
 *     受限模式下的 shell **fail-closed**；部署若显式选择"非沙箱 shell"（`shellSandbox:false`），
 *     等价于 DSH 挂 `bash-local` 而不是 `bash-sandbox`（文档标明"审批是边界"）；
 *   - 不实现 Windows ACL 后端（需 FFI），在 README/笔记里如实记为平台缺口。
 */

import fs from "node:fs";
import path from "node:path";
import type { Session } from "./session.ts";
import { isTrustPolicy } from "./policy-modes.ts";

import type { SandboxMode } from "../domain/index.ts";

export type { SandboxMode };

export const SANDBOX_MODES: readonly SandboxMode[] = ["read-only", "workspace-write", "danger-full-access"];

/** 严格更宽的阶梯（对齐 DSH 的 WIDER_MODES）。 */
export const WIDER_MODES: Record<SandboxMode, readonly SandboxMode[]> = {
  "read-only": ["workspace-write", "danger-full-access"],
  "workspace-write": ["danger-full-access"],
  "danger-full-access": [],
};

/**
 * 两个模式的**交集**（更窄的那个）。
 *
 * 用途：上级把自己的能力授予下级时，**授予不能提权**。
 * 上级只有 read-only 时，无论它声明授予什么，下级最多只能 read-only。
 */
export function narrowerMode(a: SandboxMode, b: SandboxMode): SandboxMode {
  if (a === b) return a;
  if (a === "read-only" || b === "read-only") return "read-only";
  if (a === "workspace-write" || b === "workspace-write") return "workspace-write";
  return "danger-full-access";
}

/** schema 里枚举的升权目标（schema 是全局的；"当前模式"在执行时校验）。 */
export const ESCALATION_TARGETS: readonly SandboxMode[] = ["workspace-write", "danger-full-access"];

export const SANDBOX_ESCALATION_ERROR_CODES = [
  "SANDBOX_ESCALATION_INVALID_ARGUMENT",
  "SANDBOX_ESCALATION_UNAVAILABLE",
  "SANDBOX_ESCALATION_REJECTED",
  "SANDBOX_ESCALATION_CANCELLED",
  "SANDBOX_UNAVAILABLE",
] as const;

export type SandboxErrorCode = (typeof SANDBOX_ESCALATION_ERROR_CODES)[number];

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  constructor(code: SandboxErrorCode, message: string) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
  }
}

// ─────────────────────── 提权词汇（对齐 DSH） ───────────────────────

export function validateEscalationArgs(sandboxPermissions: unknown, justification: unknown): void {
  const perms = sandboxPermissions === undefined ? undefined : String(sandboxPermissions);
  const reason = justification === undefined ? undefined : String(justification);
  if (perms !== undefined && reason === undefined) {
    throw new SandboxError("SANDBOX_ESCALATION_INVALID_ARGUMENT", "invalid escalation: sandbox_permissions requires a justification");
  }
  if (reason !== undefined && perms === undefined) {
    throw new SandboxError("SANDBOX_ESCALATION_INVALID_ARGUMENT", "invalid escalation: justification is only valid together with sandbox_permissions");
  }
  if (reason !== undefined && reason.trim().length === 0) {
    throw new SandboxError("SANDBOX_ESCALATION_INVALID_ARGUMENT", "invalid justification: expected a non-empty sentence");
  }
  if (perms !== undefined && !ESCALATION_TARGETS.includes(perms as SandboxMode)) {
    throw new SandboxError(
      "SANDBOX_ESCALATION_INVALID_ARGUMENT",
      `invalid escalation target: expected one of ${ESCALATION_TARGETS.join(" / ")}`,
    );
  }
}

/** 拒绝标记（模型看到的确切文本，和 DSH 一致）。 */
export function sandboxDenialMarker(mode: SandboxMode): string {
  return `[sandbox: file access denied under ${mode} mode]`;
}

/** 同轮升权提示（拒绝时一起给，避免依赖模型记得工具描述）。 */
export function escalationHintMarker(subject: string): string {
  return (
    `[sandbox: escalation available — retry this exact ${subject} once with ` +
    `sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`
  );
}

/** `sandbox_permissions` 参数的模型侧描述（对齐 DSH 的四种模式规则）。 */
export function escalationParamDescription(subject: string): string {
  return (
    `仅当当前沙箱模式拒绝你的操作、且确实需要更宽权限时才填。必须与 justification 成对；` +
    `目标必须比当前模式**严格更宽**（read-only → workspace-write / danger-full-access；` +
    `workspace-write → danger-full-access），只对本次调用生效，会弹给用户审批。` +
    `例：{ sandbox_permissions: "workspace-write", justification: "需要写 node_modules 才能跑测试" }` +
    `（subject=${subject}）`
  );
}

// ─────────────────────── 模式解析（会话日志持久化） ───────────────────────

export interface SandboxConfig {
  /** 部署默认模式（对齐 DSH 默认 read-only） */
  mode: SandboxMode;
  /** 会话 cwd 作为工作区根 */
  workspaceRoot: string;
  /** 额外可写目录（workspace-write 下） */
  additionalWritableRoots?: string[];
  /** shell 是否必须沙箱（false = 显式选择非沙箱 shell，等价 DSH 的 bash-local） */
  shellSandbox: boolean;
}

export function validateMode(value: unknown, fallback: SandboxMode = "read-only"): SandboxMode {
  if (value === undefined) return fallback;
  const mode = String(value);
  if (!SANDBOX_MODES.includes(mode as SandboxMode)) {
    throw new SandboxError("SANDBOX_UNAVAILABLE", `invalid sandbox mode: ${mode}（只能是 ${SANDBOX_MODES.join(" / ")}）`);
  }
  return mode as SandboxMode;
}

/** 会话模式切换事件（非 surface，回放保留）。 */
export function appendSessionMode(session: Session, mode: SandboxMode): void {
  session.append("sandbox/mode", { mode });
}

/** 折叠当前会话模式：最近一次 `sandbox/mode`，没切换过用部署默认。 */
export function resolveSandboxMode(
  events: ReadonlyArray<{ type: string; data?: Record<string, unknown> }>,
  deployDefault: SandboxMode,
): SandboxMode {
  let mode = deployDefault;
  for (const event of events) {
    if (event.type !== "sandbox/mode") continue;
    const raw = event.data?.mode;
    if (typeof raw === "string" && SANDBOX_MODES.includes(raw as SandboxMode)) mode = raw as SandboxMode;
  }
  return mode;
}

/**
 * 本次调用的**生效**沙箱模式 = 策略覆盖 + 会话日志。
 *
 * 为什么覆盖放在这里：`trust`（完全信任）的语义就是"本机全盘"，用户切到它之后
 * 沙箱必须立刻放开；而沙箱模式本身是会话级状态（`/sandbox` 写进日志）。
 * 两个轴交叉时**以策略为准**，否则会出现"选了完全信任、写工作区外仍被拒"的自相矛盾状态。
 * 反过来，切回其它策略时会话里的沙箱模式自动恢复生效 —— 覆盖是无状态的，不写日志。
 */
export function sandboxModeForPolicy(
  policyName: string,
  events: ReadonlyArray<{ type: string; data?: Record<string, unknown> }>,
  deployDefault: SandboxMode,
): SandboxMode {
  if (isTrustPolicy(policyName)) return "danger-full-access";
  return resolveSandboxMode(events, deployDefault);
}

// ─────────────────────── 路径边界 ───────────────────────

/**
 * 规范化为"真实绝对路径"（尽量解符号链接；不存在时退回 resolve）。
 *
 * **必须解析最近存在的祖先**：写新文件时目标本身不存在，若直接 `path.resolve`
 * 就会漏掉工作区里的目录联接（Windows junction / POSIX 软链）——
 * `ws\esc -> 工作区外` 时 `ws\esc\新文件` 会被判成"在工作区内"，实际写到外面。
 */
export function realish(p: string): string {
  const abs = path.resolve(p);
  // 从目标往上找第一个存在的祖先；不存在的层级只是文件名，不含链接
  let existing = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(existing);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return abs; // 到根仍不存在：退回字面路径
      tail.push(path.basename(existing));
      existing = parent;
    }
  }
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? realish(p).toLowerCase() : realish(p);
}

/** target 是否在 root 内（Windows 大小写不敏感；用 realpath 防软链/junction 逃逸）。 */
export function isWithin(root: string, target: string): boolean {
  const r = normalizeForCompare(root);
  const t = normalizeForCompare(target);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** 当前模式下允许写的根（对齐 DSH：workspace-write = 工作区 + 额外根；read-only 无）。 */
export function writableRoots(policy: SandboxConfig): string[] {
  if (policy.mode === "danger-full-access") return [policy.workspaceRoot];
  if (policy.mode === "read-only") return [];
  return [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].map((root) => path.resolve(root));
}

/** 写操作是否被允许；返回 null 表示允许，否则给拒绝原因。 */
export function checkWrite(policy: SandboxConfig, target: string): string | null {
  if (policy.mode === "danger-full-access") return null;
  if (policy.mode === "read-only") return "read-only 模式不允许任何写入";
  const roots = writableRoots(policy);
  if (roots.some((root) => isWithin(root, target))) return null;
  return `workspace-write 模式只允许写工作区（${roots.join("、")}）`;
}

// ─────────────────────── 运行时上下文投影（对齐 DSH：模型每次看到有效策略） ───────────────────────

export function projectSandbox(policy: SandboxConfig): string | null {
  if (policy.mode === "danger-full-access") {
    return null; // 完全不限制：不占 token（DSH 也只在受限时描述）
  }
  const lines = [
    `当前沙箱模式：**${policy.mode}**（文件写入边界：${policy.mode === "read-only" ? "无（全部只读）" : writableRoots(policy).join("、")}）。`,
  ];
  if (policy.mode === "read-only") {
    lines.push(
      "写文件、执行命令、联网类工具会被拒绝。确有需要时，在**同一次调用**里加 `sandbox_permissions`（最窄的足够模式）+ `justification`（一句话理由），会弹给用户审批；只对那一次生效。",
    );
  } else {
    lines.push(
      "写工作区外的路径、或需要 danger-full-access 的操作会被拒绝；可用 `sandbox_permissions` + `justification` 申请一次升权。",
    );
  }
  return lines.join("\n");
}

/** 把 SandboxError 转成工具结果（带码 + 可行动说明）。 */
export function sandboxFailure(err: unknown, subject: string, mode: SandboxMode): string {
  if (err instanceof SandboxError) {
    const hint =
      err.code === "SANDBOX_ESCALATION_INVALID_ARGUMENT" || err.code === "SANDBOX_UNAVAILABLE"
        ? ""
        : escalationHintMarker(subject);
    return `${sandboxDenialMarker(mode)} ${err.message}${hint ? `\n${hint}` : ""}（${err.code}）`;
  }
  return `沙箱错误：${err instanceof Error ? err.message : String(err)}`;
}
