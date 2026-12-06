/**
 * ask_user：让**模型**向用户提一批问题，并拿到结构化答案（0.6，定版 A~D + E/F/G）。
 *
 * ============================================================================
 * 一、它和审批的区别（这一节最该记住的一句话）
 * ============================================================================
 *
 *   审批：**系统**问人「这个动作能不能做」，人只会给是/否；
 *   提问：**模型**问人「你到底要什么」，人给的是**内容**。
 *
 * 所以它不是"再加一个审批分支"，而是一个普通工具：`run()` 里 `await` 一个通道，
 * 答案从返回值回到工具结果里。循环一行都不用改 —— 循环仍然只认识 `tool-call`。
 *
 * ============================================================================
 * 二、答案为什么是结构化 JSON，且必须进 tool_result
 * ============================================================================
 *
 * 直觉上「用户的回答是用户的发言，应该是一条 user 消息」。但那样做会碰上硬约束：
 * 工具不能在批次中途改 surface（README §10），否则节点会插到
 * `assistant(tool_use)` 和 `tool/result` 之间 → 真实 API 直接 400。
 *
 * 所以答案进 tool_result，形如：
 *
 *   {"answers":[{"id":"db","selected":["SQLite"]},{"id":"files","selected":[],"note":"…"}]}
 *
 * 选 JSON 而不是散文，是为了让**投影能读懂它**（core/question-state.ts 靠它折叠状态）：
 * 机器可读的东西必须机器可读，否则状态就得再单独记一份 —— 那就又有了两个真相。
 *
 * 跳过某题 = `selected: []` 且无 `custom`。它不是失败，也不是许可。
 *
 * ============================================================================
 * 三、前台窗口到点 ≠ 问题作废
 * ============================================================================
 *
 * 通道等 `waitMs` 之后返回 `pending`，工具就返回
 *
 *   {"pending":true,"callId":"…","message":"…"}
 *
 * 这不带 `isError`：问题仍然可以回答，用户后来的答案会以一条
 * `source=user-question-reply` 的 user 消息回到下一轮。
 */

import { newId } from "../core/id.ts";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import { validateAnswers } from "../core/question-state.ts";
import type {
  AnswerItem,
  Emit,
  QuestionChannel,
  QuestionItem,
  QuestionOption,
  QuestionRequest,
  Tool,
  ToolOutcome,
} from "../domain/index.ts";

/** 一次最多问几道题（和 Claude Code 的硬上限一致；再多就该拆成多次调用）。 */
export const MAX_QUESTIONS = 4;
/** 每道题的选项上限；给了 options 就至少要两个。 */
export const MAX_OPTIONS = 5;
export const MIN_OPTIONS = 2;
/** 单道题的长度上限：提问的价值在于"一句话让人能答"。 */
const MAX_QUESTION_CHARS = 500;

export interface AskUserToolOptions {
  channel: QuestionChannel;
  emit?: Emit;
  /**
   * 前台等多久（毫秒），0 = 一直等。
   * 由装配层决定：CLI 传 0（人就在终端前），Web 传配置值（页面可能已经关了）。
   */
  waitMs?: number;
}

/** 校验一批问题。**不静默改写入参**：超限/重复/缺字段一律当场拒绝。 */
export function validateQuestions(raw: unknown): { ok: true; questions: QuestionItem[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: `questions 应为数组，实际收到 ${typeof raw}。` };
  if (raw.length === 0) return { ok: false, error: "questions 不能为空：至少问一道题。" };
  if (raw.length > MAX_QUESTIONS) {
    return {
      ok: false,
      error: `一次问了 ${raw.length} 道题，超过上限 ${MAX_QUESTIONS}。请只留下真正需要用户决定的几道（其余你自己判断），或拆成多次调用。`,
    };
  }

  const questions: QuestionItem[] = [];
  const ids = new Set<string>();
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `questions[${i}] 应为对象。` };
    }
    const r = item as Record<string, unknown>;
    const id = String(r.id ?? "").trim();
    const question = String(r.question ?? "").trim();
    if (!id) return { ok: false, error: `questions[${i}] 缺少 id（同一批里要唯一，答案靠它路由）。` };
    if (ids.has(id)) return { ok: false, error: `questions 里 id「${id}」重复了。` };
    ids.add(id);
    if (!question) return { ok: false, error: `questions[${i}]（id=${id}）缺少 question。` };
    if (question.length > MAX_QUESTION_CHARS) {
      return {
        ok: false,
        error: `问题（id=${id}）过长（${question.length} 字符 > ${MAX_QUESTION_CHARS}）。请压成一句用户可以一句话回答的话。`,
      };
    }

    const checked = validateOptions(r.options, id);
    if (!checked.ok) return checked;

    questions.push({
      id,
      question,
      ...(String(r.header ?? "").trim() ? { header: String(r.header).trim() } : {}),
      ...(String(r.detail ?? "").trim() ? { detail: String(r.detail).trim() } : {}),
      ...(checked.options.length > 0 ? { options: checked.options } : {}),
      ...(r.multi_select === true ? { multiSelect: true } : {}),
    });
  }
  return { ok: true, questions };
}

/**
 * 校验一道题的选项。
 *
 * **不静默改写模型的入参**：曾经这里会悄悄去重、悄悄把第 6 个及以后的选项扔掉 ——
 * 模型不知道被吞了，还会按"有 5 个选项"继续推理（0.1 的「静默错比报错贵」）。
 */
export function validateOptions(
  raw: unknown,
  questionId = "?",
): { ok: true; options: QuestionOption[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, options: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `问题（id=${questionId}）的 options 应为数组。` };

  const options: QuestionOption[] = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object") {
      return { ok: false, error: `问题（id=${questionId}）的 options[${i}] 应为对象 { label, description? }。` };
    }
    const label = String((item as Record<string, unknown>).label ?? "").trim();
    if (!label) return { ok: false, error: `问题（id=${questionId}）的 options[${i}] 缺少非空的 label。` };
    if (options.some((o) => o.label === label)) {
      return {
        ok: false,
        error: `问题（id=${questionId}）的 options 里有重复 label「${label}」—— 用户点了它，模型不知道指的是哪个。`,
      };
    }
    const description = String((item as Record<string, unknown>).description ?? "").trim();
    options.push(description ? { label, description } : { label });
  }

  if (options.length === 0) return { ok: true, options };
  if (options.length === 1) {
    return {
      ok: false,
      error: `问题（id=${questionId}）只给了 1 个选项（「${options[0].label}」）—— 只有一个选项不叫选择。至少 ${MIN_OPTIONS} 个，或者不给 options 直接提开放问题。`,
    };
  }
  if (options.length > MAX_OPTIONS) {
    return {
      ok: false,
      error: `问题（id=${questionId}）有 ${options.length} 个选项，超过上限 ${MAX_OPTIONS}。请挑出真正需要用户取舍的几个，再重新调用。`,
    };
  }
  return { ok: true, options };
}

/** 跳过某题时附带的说明：只给模型看，投影读它没坏处。 */
const SKIP_NOTE = "selected 为空且没有 custom 的题 = 用户看过后跳过了这一题：不带它继续，不要再问，也不要把跳过当成许可。";

/**
 * 答案的**权限含义**声明。
 *
 * `ask_user` 是"模型问人"——人和模型在这里是**合作**关系；审批是"系统问人"，
 * 人给的是**授权**。两者在日志里都是"用户的字"，模型很容易把"用户答了"读成
 * "用户准了"。所以答案载荷里固定带一句边界声明：
 *   - 它是**信息/偏好**，不是对任何具体动作的批准；
 *   - 要动手（改文件、跑命令、联网、越界）仍要过 policy 的审批检查点。
 *
 * 写进内容而不是只写进工具描述：提示词会被压缩/遗忘，工具结果在历史里。
 */
const NOT_AUTHORIZATION =
  "注意：用户回答的是**问题**（信息/偏好），不是对任何具体动作的授权。" +
  "要改文件、执行命令、访问网络或越界访问，仍然要走审批检查点，不要在回答里自行推断「用户已同意」。";

/** 渲染成功答案（结构化 JSON + 一句 note）。 */
export function formatAnswers(answers: AnswerItem[]): string {
  const skipped = answers.filter((a) => a.selected.length === 0 && !a.custom).map((a) => a.id);
  const payload: Record<string, unknown> = { kind: "answers", answers, note: NOT_AUTHORIZATION };
  if (skipped.length > 0) payload.skip_note = SKIP_NOTE;
  return JSON.stringify(payload);
}

/** 前台到点的结果：**不是失败**，问题仍可回答。 */
export function formatPending(callId: string, waitMs: number): string {
  const waited = waitMs > 0 ? `${Math.round(waitMs / 1000)} 秒` : "前台窗口";
  return JSON.stringify({
    pending: true,
    callId,
    message:
      `前台等了 ${waited} 没人回答。问题仍然可以回答：用户之后作答会以一条 user 消息回来` +
      `（kind=answer_to_pending_question，带同一个 callId）。` +
      `继续做不依赖它的工作；不要把"还没答"当成"被拒绝"，也不要当成"被批准"。`,
  });
}

export function createAskUserTool(opts: AskUserToolOptions): Tool {
  const { channel, session, emit, waitMs = 0 } = opts;

  return {
    name: "ask_user",
    description:
      "向用户提一批问题并等待回答。只在**你确实无法自己判断、且答案会改变你接下来做什么**时使用：" +
      "需求有歧义、要在几个方案里选一个、缺少只有用户才知道的信息（偏好/环境/授权范围）。" +
      "能用工具查到的不要问（先 read_file / grep），能自己决定的小事不要问。" +
      `一次最多 ${MAX_QUESTIONS} 道题，每道题给 2-${MAX_OPTIONS} 个选项；想允许多选就把 multi_select 设为 true。` +
      "如果你倾向某个选项，把它放在第一个，并在 label 末尾加「(Recommended)」。",
    // 不改外部世界：只把问题交给人。policy=readonly 下也可以问（只读策略拦的是"写"，不是"说话"）。
    risk: "read",
    // 显式独占：提问要占住"人在看什么"这个稀缺资源，两个问题同时挂起只会让人困惑。
    isConcurrencySafe: () => false,
    // ── 系统提示词段位：加这个工具就自动多一段说明 ──
    promptSection: {
      order: SECTION_ORDERS.TOOL_ASK_USER,
      render: () =>
        `关于向用户提问（ask_user）：
- 先自己查。用 read_file / grep / list_dir 能弄清楚的事不要问用户。
- 只在**答案会改变你接下来怎么做**时问；一次最多 ${MAX_QUESTIONS} 道题，问句要短、要能一句话回答。
- 有明确候选时给 options；倾向某个就把推荐项放第一并在 label 末尾加「(Recommended)」；允许多选时设 multi_select。
- 不要用 ask_user 代替"请求批准"，也不要问"我可以继续吗"。
- 读答案时要当心：用户可能在答案里要求澄清、改变方案，或让你先别继续 —— 以原话（\`custom\`）为准。
- 用户可能**跳过**某题（\`selected\` 为空）、也可能**前台超时**（返回 pending）。跳过 ≠ 失败 ≠ 许可；
  pending 也 ≠ 被拒绝 —— 按最合理的假设继续，并在结论里写清你假设了什么。
- 用户回答了之后按回答继续，不要重复问同一件事。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        questions: {
          type: "array",
          description: "要问用户的问题（1-4 道）。每道题有自己的 id，答案按 id 返回。",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string", description: "这道题的稳定 id（同一批内唯一，例如「db」「scope」）" },
              question: { type: "string", description: "问题本身，一句话说清" },
              header: { type: "string", description: "卡片上的短标题（可选，例如「确认」「选方案」）" },
              detail: { type: "string", description: "辅助说明（可选）：为什么问、已经查到什么" },
              options: {
                type: "array",
                description: `可选：给 2-${MAX_OPTIONS} 个候选。用户仍然可以自由作答`,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    label: { type: "string", description: "选项文字（简短）" },
                    description: { type: "string", description: "这个选项意味着什么（可选）" },
                  },
                  required: ["label"],
                },
              },
              multi_select: { type: "boolean", description: "是否允许多选（默认 false）" },
            },
            required: ["id", "question"],
          },
        },
      },
      required: ["questions"],
    },

    async run(input, ctx): Promise<ToolOutcome> {
      // ── 校验：所有"坏入参"都在打扰人之前拦下（人的注意力是这里最贵的资源） ──
      const checked = validateQuestions(input.questions);
      if (!checked.ok) return { content: `错误：${checked.error}`, isError: true };
      const questions = checked.questions;

      const callId = ctx.callId ?? newId("q");
      const req: QuestionRequest = { callId, questions };

      // 事件只是**通知**（谁在等、给 UI 画卡）；状态不靠它，靠日志投影。
      emit?.("ask/required", {
        callId,
        questions,
        channel: channel.name,
        waitMs,
      });

      const outcome = await channel.ask(req, ctx.signal ? { signal: ctx.signal } : undefined);

      if (outcome.kind === "unavailable") {
        emit?.("ask/unavailable", { callId, reason: outcome.reason, channel: channel.name });
        return {
          content:
            `[未获得回答] 没有人回答你的提问：${outcome.reason}。\n` +
            `注意：这不等于用户拒绝了你 —— 问题没有被看到，用户没有表态，不要据此改变方案。\n` +
            `接下来：按最合理的假设继续，并在最后明确写出你假设了什么；不要重复调用 ask_user 问同一件事。`,
          isError: true,
        };
      }

      if (outcome.kind === "pending") {
        emit?.("ask/pending", { callId, channel: channel.name });
        return { content: formatPending(callId, waitMs) };
      }

      // 答案要能对上这批问题（多选/单选/未知 id 都在这里拦住）
      const invalid = validateAnswers(questions, outcome.answers);
      if (invalid) {
        return { content: `错误：通道返回的答案对不上这次提问 —— ${invalid}`, isError: true };
      }

      emit?.("ask/answered", {
        callId,
        channel: channel.name,
        answers: outcome.answers.length,
        skipped: outcome.answers.filter((a) => a.selected.length === 0 && !a.custom).length,
      });

      // 迟到回答那条路不经过这里：前台超时后，答案由装配层 steer 回来（见 core/question-state.ts）
      return { content: formatAnswers(outcome.answers) };
    },
  };
}
