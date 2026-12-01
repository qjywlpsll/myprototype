/**
 * plan mode（阶段 2 · 2.2）：**先调研设计、把计划交人批准，再执行**。
 *
 * ============================================================================
 * 一、官方先读（两个事实）
 * ============================================================================
 *
 * DSH（`packages/plan/plan-mode`，一个包）：
 *   - 状态：**只记日志的整值替换事件 `plan/mode`**，最新值即状态；恢复/fork/压缩都靠折叠；
 *   - 引导是**软性层**：注册一个提示词段落 + `exit_plan_mode` 工具，**所有工具仍然可用**；
 *     README 明说"它不限制 agent；需要强制限制请用沙箱模式与审批"；
 *   - 进入：`/plan` 命令（可带消息/附件）；退出：`exit_plan_mode`，计划必须是 Markdown 且**以 # 标题开头**；
 *     用户评审 Approve（离开模式）或 Keep planning（带反馈回去改）；
 *   - 没有交互评审通道时 `exit_plan_mode` 直接失败，`/plan off` 是手动退路；
 *   - 模式变更在轮次开启期间"待生效"，到下一个 pre-step 才追加。
 *
 * Claude Code：
 *   - plan mode 是一个**权限模式**（`toolPermissionContext.mode = 'plan'`），进入要用户授权
 *     （`EnterPlanMode` 工具触发权限请求，或用户 shift+tab）；
 *   - 计划不是工具参数，而是**写到 plan 文件**（plans 目录 + 会话 slug）；
 *     `ExitPlanMode` 不接收计划内容，它读文件、提交给用户评审；批了才回到执行；
 *   - 上下文注入"MUST NOT make any edits（除 plan 文件外）"——**执行边界主要是提示词 + 权限层**；
 *   - 压缩时特殊处理 plan 文件路径，保证计划不随历史被压掉。
 *
 * ============================================================================
 * 二、我们的取舍（单用户 + 学习项目）
 * ============================================================================
 *
 *   - 状态：日志事件 `plan/mode { active, plan? }`（整值替换，last-wins）——对齐 DSH；
 *   - 进入：用户命令（CLI `/plan`、`--plan`、Web 按钮），**不给模型"主动进入"的工具**
 *     （DSH 也只有用户命令；Claude 的 EnterPlanMode 需要权限授权，效果相近）；
 *   - 计划：`exit_plan_mode({ plan })` 传 Markdown（要求 `#` 标题），通过**审批通道**审阅
 *     （CLI stdin / Web 审批卡 / allow 策略自动批）；批准后才落"退出模式"；
 *   - 执行边界：**默认严格只读**（`planModeStrict=true`）——loop 在策略检查点拒绝 risk≠read 的工具；
 *     这是我们对 DSH"软引导"的有意收紧（DSH 说"限制请用沙箱/审批"，我们直接把只读做进守卫）；
 *     想还原 DSH 行为可以设 `planModeStrict=false`；
 *   - 计划文本存事件里（不进历史消息），每步投影；压缩/恢复后仍在。
 */

import type { Session } from "./session.ts";

export interface PlanModeState {
  active: boolean;
  /** 最近一次提交的计划全文（Markdown，以 # 标题开头） */
  plan?: string;
  /** 计划被批准的时间（仅记录，用于审计/展示） */
  approvedAt?: string;
  updatedAt: string;
}

export const EMPTY_PLAN_MODE: PlanModeState = { active: false, updatedAt: "" };

/** 计划全文上限（防止把日志/上下文撑爆）。 */
export const MAX_PLAN_CHARS = 8_000;

export function readPlanMode(events: ReadonlyArray<{ type: string; data?: Record<string, unknown> }>): PlanModeState {
  let state: PlanModeState = EMPTY_PLAN_MODE;
  for (const event of events) {
    if (event.type !== "plan/mode") continue;
    const active = event.data?.active === true;
    const plan = typeof event.data?.plan === "string" ? event.data.plan : undefined;
    const approvedAt = typeof event.data?.approvedAt === "string" ? event.data.approvedAt : undefined;
    state = {
      active,
      ...(plan ? { plan } : {}),
      ...(approvedAt ? { approvedAt } : {}),
      updatedAt: typeof event.data?.updatedAt === "string" ? event.data.updatedAt : new Date().toISOString(),
    };
  }
  return state;
}

export function appendPlanMode(session: Session, state: Omit<PlanModeState, "updatedAt">): PlanModeState {
  const next: PlanModeState = { ...state, updatedAt: new Date().toISOString() };
  session.append("plan/mode", {
    active: next.active,
    ...(next.plan ? { plan: next.plan } : {}),
    ...(next.approvedAt ? { approvedAt: next.approvedAt } : {}),
    updatedAt: next.updatedAt,
  });
  return next;
}

/**
 * 运行时上下文里的 plan mode 投影（每步注入，抗压缩）。
 * 只在激活时出现——退出后不占 token。
 */
export function projectPlanMode(state: PlanModeState): string | null {
  if (!state.active) return null;
  const lines = [
    "当前处于**计划模式**（plan mode）：",
    "- 只做调研与设计：**不要修改任何文件、不要执行有副作用的命令**（读取/搜索/分析可以）。",
    "- 完成后调用 `exit_plan_mode` 提交完整计划；计划必须是 Markdown，且**第一行是以 # 开头的标题**。",
    "- 提交后会交给用户审阅：批准才退出并开始执行；被拒绝会带着反馈回来，让你继续修改计划。",
  ];
  if (state.plan) {
    lines.push("", "最近一次提交的计划（可能已被拒绝，等待你修订）：", truncate(state.plan, 1_200));
  }
  return lines.join("\n");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…（计划已截断）` : text;
}

export type PlanModeErrorCode = "PLAN_NOT_ACTIVE" | "PLAN_INVALID" | "PLAN_REVIEW_UNAVAILABLE";

export class PlanModeError extends Error {
  readonly code: PlanModeErrorCode;
  constructor(code: PlanModeErrorCode, message: string) {
    super(message);
    this.name = "PlanModeError";
    this.code = code;
  }
}

/** 校验提交的计划：非空、Markdown 标题开头、长度上限（对齐 DSH 的"以 # 开头"）。 */
export function validatePlan(value: unknown): string {
  const plan = String(value ?? "").trim();
  if (plan.length === 0) throw new PlanModeError("PLAN_INVALID", "plan 不能为空：请把完整计划放进 plan 参数");
  if (plan.length > MAX_PLAN_CHARS) {
    throw new PlanModeError("PLAN_INVALID", `plan 太长（${plan.length} > ${MAX_PLAN_CHARS} 字符），请精简`);
  }
  if (!/^#\s+\S/m.test(plan)) {
    throw new PlanModeError("PLAN_INVALID", "plan 必须以 Markdown 标题开头（第一行形如 `# 计划标题`）");
  }
  return plan;
}

/** 新建一个审批 id（和 Web 审批卡的 id 形状一致）。 */
export function newPlanReviewId(): string {
  return `plan_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}
