/**
 * 提问的状态 = 从日志折叠出来的一份投影（E/F/G 里的 G，也是这三件事的地基）。
 *
 * ============================================================================
 * 为什么问题状态不能存在内存里
 * ============================================================================
 *
 * "这次调用还能不能拿到答案"（前台等待）和"这个问题还答不答"（状态）寿命不同：
 *   - 前台等待：一次 `await`，窗口到点就结束；
 *   - 提问状态：用户十分钟后作答依然有效。
 *
 * 把后者放进内存 promise，就等于规定"超时即作废"（我们第一版就是这样）。
 * 官方 DSH 的做法是**全部从日志派生**：`tool/call` 开一个问题，`tool/result` 的
 * pending 载荷把它标成 `continued`，答案批次把它移进 `settled`，迟到的答案是一条
 * `source=user-question-reply` 的 user 消息。于是：
 *
 *   - 进程重启/页面刷新后，状态照样算得出来（**没有第二份真相**）；
 *   - 任何消费者（Web、CLI、脚本）读同一份折叠结果；
 *   - **不需要额外的审计事件** —— 问题在调用入参里，答案在结果里。
 *
 * 这正是我们在 0.4 立下的判据：**事实可派生，发言必留痕**。
 *
 * ============================================================================
 * 状态机
 * ============================================================================
 *
 *   tool call ──▶ open ──(结果 = answers)────▶ settled(answered)
 *                  │
 *                  ├──(结果 = pending)───────▶ continued ──(user-question-reply)──▶ settled(answered)
 *                  ├──(结果 = 中断补写)───────▶ continued
 *                  └──(结果 = 失败/取消)──────▶ settled(failed)
 */

import type { AnswerItem, QuestionItem } from "../domain/index.ts";

/** 折叠只需要这两样；`Session.log` 的事件结构天然满足。 */
export interface QuestionLogEvent {
  type: string;
  data: Record<string, unknown>;
}

export type QuestionPhase = "open" | "continued";

export interface ActiveQuestion {
  callId: string;
  questions: QuestionItem[];
  /** `open`：这次调用还没返回，答案还可能从工具结果里拿到；`continued`：只能靠后续 user 消息 */
  state: QuestionPhase;
}

export interface SettledQuestion {
  callId: string;
  /** `answered` 带答案；`failed`（取消/通道异常/中断不算失败，只有真失败算）没有答案 */
  outcome: "answered" | "failed";
  answers: AnswerItem[];
}

export interface QuestionProjection {
  /** 还能答的问题，按提问顺序 */
  active: ActiveQuestion[];
  /** 已经结算的，按结算顺序 */
  settled: SettledQuestion[];
}

export const EMPTY_QUESTIONS: QuestionProjection = { active: [], settled: [] };

// ─────────────────────── 结果载荷的解析 ───────────────────────

/** 工具结果里的结构化载荷（ask_user 成功时就是它）。 */
export interface AnswersPayload {
  kind: "answers";
  answers: AnswerItem[];
  /** 跳过某题时附带的说明（只给模型看，投影忽略） */
  note?: string;
}
export interface PendingPayload {
  kind: "pending";
  callId: string;
  message?: string;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** 宽松地读一份答案数组（工具结果或迟到消息都可能是手写的）。 */
export function readAnswers(raw: unknown): AnswerItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AnswerItem[] = [];
  for (const item of raw) {
    const r = asRecord(item);
    if (!r) continue;
    const id = typeof r.id === "string" ? r.id : "";
    if (!id) continue;
    const selected = Array.isArray(r.selected) ? r.selected.filter((s): s is string => typeof s === "string") : [];
    const custom = typeof r.custom === "string" && r.custom.trim() ? r.custom.trim() : undefined;
    out.push({ id, selected, ...(custom ? { custom } : {}) });
  }
  return out;
}

/** 解析工具结果内容：答案批次 / pending / 其它（失败或普通文本）。 */
export function parseAskResult(content: string): AnswersPayload | PendingPayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  const r = asRecord(parsed);
  if (!r) return undefined;
  if (r.pending === true) {
    const callId = typeof r.callId === "string" ? r.callId : "";
    return { kind: "pending", callId, ...(typeof r.message === "string" ? { message: r.message } : {}) };
  }
  const answers = readAnswers(r.answers);
  if (!answers) return undefined;
  return { kind: "answers", answers, ...(typeof r.note === "string" ? { note: r.note } : {}) };
}

/** 迟到回答的 user 消息正文（就是模型看到的那段）。 */
export function lateAnswerText(callId: string, questions: QuestionItem[], answers: AnswerItem[]): string {
  return JSON.stringify({
    kind: "answer_to_pending_question",
    tool: "ask_user",
    callId,
    questions,
    answers,
  });
}

/** 从一条 user 消息里读回迟到回答。 */
export function parseLateAnswer(content: string): { callId: string; answers: AnswerItem[] } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  const r = asRecord(parsed);
  if (!r || r.kind !== "answer_to_pending_question") return undefined;
  const callId = typeof r.callId === "string" ? r.callId : "";
  const answers = readAnswers(r.answers);
  if (!callId || !answers) return undefined;
  return { callId, answers };
}

// ─────────────────────── 折叠 ───────────────────────

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (asRecord(b)?.type === "text" ? String(asRecord(b)?.text ?? "") : ""))
    .join("");
}

/** 中断修复补写的那条合成结果（我们这里是中文句子 + TOOL_OUTCOME_UNKNOWN 标记）。 */
function isInterruptedResult(content: string): boolean {
  return content.includes("TOOL_OUTCOME_UNKNOWN");
}

/** 一次工具调用是不是 ask_user，以及它的入参能不能读成一批问题。 */
function questionsOfCall(input: unknown): QuestionItem[] | undefined {
  const r = asRecord(input);
  const raw = r?.questions;
  if (!Array.isArray(raw)) return undefined;
  const out: QuestionItem[] = [];
  for (const item of raw) {
    const q = asRecord(item);
    if (!q || typeof q.id !== "string" || typeof q.question !== "string") continue;
    out.push({
      id: q.id,
      question: q.question,
      ...(typeof q.header === "string" ? { header: q.header } : {}),
      ...(typeof q.detail === "string" ? { detail: q.detail } : {}),
      ...(Array.isArray(q.options) ? { options: q.options as QuestionItem["options"] } : {}),
      ...(q.multi_select === true || q.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/** 折叠一条事件。返回**同一个对象**表示"这条事件与提问无关"（便于上层做引用比较/短路）。 */
export function applyQuestionEvent(state: QuestionProjection, event: QuestionLogEvent): QuestionProjection {
  switch (event.type) {
    case "assistant/message": {
      const message = asRecord(event.data.message);
      if (!Array.isArray(message?.content)) return state;
      let active = state.active;
      let changed = false;
      for (const block of message.content) {
        const b = asRecord(block);
        if (b?.type !== "tool-call" || b.name !== "ask_user" || typeof b.id !== "string") continue;
        const questions = questionsOfCall(b.input);
        if (!questions) continue;
        active = [...active.filter((q) => q.callId !== b.id), { callId: b.id, questions, state: "open" as const }];
        changed = true;
      }
      return changed ? { ...state, active } : state;
    }

    case "tool/result": {
      const callId = typeof event.data.callId === "string" ? event.data.callId : "";
      const idx = state.active.findIndex((q) => q.callId === callId);
      if (idx === -1) return state;
      const content = String(event.data.content ?? "");
      const isError = event.data.isError === true;
      const parsed = isError ? undefined : parseAskResult(content);
      const name = String(event.data.name ?? "");

      // 不是 ask_user 的结果（防御：同名 callId 不会重复，但结果类型要认）
      if (name && name !== "ask_user") return state;

      if (parsed?.kind === "answers") {
        const settled: SettledQuestion = { callId, outcome: "answered", answers: parsed.answers };
        return {
          active: state.active.filter((q) => q.callId !== callId),
          settled: [...state.settled, settled],
        };
      }
      if (parsed?.kind === "pending" || isInterruptedResult(content)) {
        // pending 载荷 / 中断补写的合成结果 → 这次调用结束了，但**问题还能答**
        return {
          ...state,
          active: state.active.map((q) => (q.callId === callId ? { ...q, state: "continued" } : q)),
        };
      }
      // 其余（被取消、通道异常、校验失败）→ 问题作废
      return {
        active: state.active.filter((q) => q.callId !== callId),
        settled: [...state.settled, { callId, outcome: "failed", answers: [] }],
      };
    }

    case "user/message": {
      if (event.data.source !== "user-question-reply") return state;
      const text = textOf(asRecord(event.data.message)?.content);
      const late = parseLateAnswer(text);
      if (!late) return state;
      if (!state.active.some((q) => q.callId === late.callId)) return state;
      return {
        active: state.active.filter((q) => q.callId !== late.callId),
        settled: [...state.settled, { callId: late.callId, outcome: "answered", answers: late.answers }],
      };
    }

    default:
      return state;
  }
}

/** 把整个日志折叠成提问状态。纯函数：同一份日志必得同一份结果。 */
export function foldQuestions(events: readonly QuestionLogEvent[]): QuestionProjection {
  let state = EMPTY_QUESTIONS;
  for (const event of events) state = applyQuestionEvent(state, event);
  return state;
}

// ─────────────────────── 答案校验 ───────────────────────

/**
 * 校验一批答案是否对应这批问题。
 *
 * 规则和官方一致：**每道题恰好出现一次**；`selected` 里的 label 必须是自己 options 里的；
 * 多选的可以选多个，单选的最多一个。返回 `undefined` 表示通过。
 *
 * 为什么要在两处（前台/迟到）都校验：迟到回答是外部输入，直接进 user 消息，
 * 若不校验，模型会看到一份对不上号的数据却不知道哪里不对。
 */
export function validateAnswers(questions: readonly QuestionItem[], answers: readonly AnswerItem[]): string | undefined {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  for (const a of answers) {
    const q = byId.get(a.id);
    if (!q) return `答案里的 id "${a.id}" 不在这次提问里（可选：${[...byId.keys()].join(", ")}）`;
    if (seen.has(a.id)) return `答案里 id "${a.id}" 出现了多次`;
    seen.add(a.id);
    if (!q.multiSelect && a.selected.length > 1) {
      return `问题 "${a.id}" 是单选，但答案给了 ${a.selected.length} 个选项`;
    }
    for (const label of a.selected) {
      if (q.options && !q.options.some((o) => o.label === label)) {
        return `问题 "${a.id}" 的答案里有不在候选里的选项「${label}」`;
      }
    }
  }
  for (const q of questions) {
    if (!seen.has(q.id)) return `答案缺少问题 "${q.id}"（每道题都要有一行，跳过就写空 selected）`;
  }
  return undefined;
}
