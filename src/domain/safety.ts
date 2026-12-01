/** 安全边界契约：策略决策 + 审批通道 + 提问通道。 */

import type { Risk, Tool } from "./tool.ts";

export type PolicyAction = "allow" | "deny" | "ask";

/**
 * 一次审批的"记住"范围。
 *
 * 三种粒度我们都在用，判据是**能不能枚举**：
 *  - 路径越界 → 记住目录（目录可枚举，磁盘不可枚举）；
 *  - 执行命令 → 记住那一条命令（永久，命令可枚举）；
 *  - 联网 → 记住**域名**（域名可枚举，URL 不可枚举）。
 */
export interface ApprovalScope {
  /** 稳定键（同键即同范围），例如 `net:host:example.com` */
  key: string;
  /** 审批卡上点"记住"时显示的文字，例如「允许 example.com（本会话）」 */
  label: string;
  /** 永久（落盘）还是仅本次会话 */
  persistent?: boolean;
}

export interface PolicyDecision {
  action: PolicyAction;
  reason: string;
  /**
   * 越界时命中的绝对路径。
   *
   * 有这个字段，审批卡才能提供"允许该目录（本会话）"这样的选项 ——
   * 否则用户只能一个个文件放行。
   */
  escapePath?: string;
  /** 这次 `ask` 可以按什么粒度被"记住"（不给则退化成"工具名+风险"） */
  rememberScope?: ApprovalScope;
}

export interface PolicyInput {
  tool: Tool | undefined;
  input: Record<string, unknown>;
  cwd: string;
}

export type Policy = (p: PolicyInput) => PolicyDecision | Promise<PolicyDecision>;

export interface ApprovalRequest {
  /** 稳定标识：Web 端靠它把"用户点了批准"对应回正在等待的那次调用 */
  id: string;
  name: string;
  risk: Risk;
  input: Record<string, unknown>;
  reason: string;
  /** 越界时命中的绝对路径（决定"记住"的粒度是目录） */
  escapePath?: string;
  /** 这一次审批可以按什么粒度记住（联网工具用它记住"域名"） */
  rememberScope?: ApprovalScope;
}

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
}

export interface ApprovalChannel {
  readonly name: string;
  ask(req: ApprovalRequest): Promise<ApprovalDecision>;
}

// ═══════════════════════════ 提问（ask_user） ═══════════════════════════

/**
 * 提问通道和审批通道**长得很像，但语义相反**：
 *
 * | | 审批 approval | 提问 question |
 * |---|---|---|
 * | 谁发起 | 策略层（围栏决定要不要问） | 模型（它遇到歧义） |
 * | 谁拥有内容 | 系统给出理由，人只给是/否 | **模型给问题，人给内容** |
 * | 结果形态 | boolean + reason | 结构化答案（每道题一行） |
 * | 记住语义 | 有（目录/命令） | 没有（同一个问题下次还得问） |
 *
 * 所以不复用 `ApprovalChannel`：把 boolean 拉成结构化答案只会让两边都长出多余的字段。
 */
export interface QuestionOption {
  /** 选项文字：用户点了它就等于这样回答 */
  label: string;
  /** 这个选项意味着什么（可选，帮用户判断） */
  description?: string;
}

/** 一批问题里的一道。答案按 `id` 路由。 */
export interface QuestionItem {
  /** 调用方给的稳定 id（同一次调用内唯一），答案原样带回 */
  id: string;
  question: string;
  /** 卡片上的短标题（可选，例如「确认」「选方案」） */
  header?: string;
  /** 辅助说明（可选）：为什么问、已经查到什么。**不进选项 label** */
  detail?: string;
  /** 候选选项；给了就是"帮我选"，但用户仍然可以自由作答 */
  options?: QuestionOption[];
  /** 允许多选（默认单选） */
  multiSelect?: boolean;
}

/** 一道题的回答。`selected: []` 且无 `custom` 表示**这一题被跳过**。 */
export interface AnswerItem {
  id: string;
  /** 选中的 label（多选时多个；单选时 0 或 1 个） */
  selected: string[];
  /** 自由文本（"Other"）：多选时可以补充，单选时可以替代 */
  custom?: string;
}

/** 一次提问请求。`callId` 就是这次工具调用的 id —— 投影、迟到回答都靠它对上号。 */
export interface QuestionRequest {
  callId: string;
  questions: QuestionItem[];
}

/**
 * 前台等待的三种结局。
 *
 * **`pending` 不是失败**：前台窗口到点了，但问题仍然可以回答 ——
 * 用户后来的答案会以一条 `source=user-question-reply` 的 user 消息回到下一轮。
 * 这是"等待"和"状态"分开之后的直接结果（状态归日志投影，见 core/question-state.ts）。
 */
export type QuestionOutcome =
  | { kind: "answered"; answers: AnswerItem[] }
  | { kind: "pending"; callId: string }
  | { kind: "unavailable"; reason: string };

/** 用户提交答案后通道的回应：是兑现了前台等待，还是迟到回答。 */
export type QuestionSettleResult =
  | { ok: true; mode: "foreground" | "late" }
  | { ok: false; reason: string };

export interface QuestionChannel {
  readonly name: string;
  /** 前台等待：要么有人答，要么窗口到点（pending），要么被取消/无终端/unavailable */
  ask(req: QuestionRequest, opts?: { signal?: AbortSignal }): Promise<QuestionOutcome>;
  /**
   * 用户提交了答案。同一个入口要能处理两种情形：
   *  - 后台还有个 await 在等 → 兑现它（`mode: "foreground"`）
   *  - 前台已经超时、但问题仍可回答 → `mode: "late"`，由装配层把答案 steer 回去
   */
  settle(callId: string, answers: AnswerItem[]): QuestionSettleResult;
  /** 运行结束/取消时清场：把还在等的问题解析成"没人回答"。 */
  cancelAll(reason: string): number;
}

