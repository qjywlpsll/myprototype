/**
 * Web 端的提问通道：**前台窗口** + **迟到回答**。
 *
 *   模型调 ask_user → 循环 await → SSE 推问答卡 → 用户填/选 → POST /api/answer
 *                                        │
 *                         ┌──────────────┴──────────────┐
 *                    窗口内答了                     窗口到点
 *                resolve answered               resolve **pending**
 *                （答案进工具结果）          （工具结果 = {pending:true,callId}）
 *                                                  问题仍在"可回答"集合里
 *                                                  用户之后作答 → 迟到回答
 *
 * ## 两条不同的"活着"
 *
 * - `foreground`：有个 `await` 在等这个 callId，兑现它就是普通答案；
 * - `answerable`：前台已经结束了，但**问题本身还能答**（投影里仍然是 `continued`）。
 *
 * 两者都在内存里，但**权威状态不在这里**：能不能答是日志投影算出来的
 * （`core/question-state.ts`），这里只负责"有没有人在等"。
 * 这样页面刷新、甚至进程重启后，卡片仍能按投影恢复（即便这时已经没有 waiter）。
 *
 * 和 `server/approval.ts` 是同一种挂起形状，但刻意没有抽成基类：
 * 审批的 payload 是"工具名 + 参数 + 风险 + 越界路径 + 记住语义"，
 * 提问的是"问题 + 选项 + 多选"。共享的是**时序**，不是数据。
 */

import type {
  AnswerItem,
  QuestionChannel,
  QuestionItem,
  QuestionOutcome,
  QuestionRequest,
  QuestionSettleResult,
} from "../domain/index.ts";

export interface WebQuestionOptions {
  /** 前台等多久（毫秒）；0 = 一直等。默认 120 秒 */
  waitMs?: number;
}

interface Foreground {
  resolve(outcome: QuestionOutcome): void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface Answerable {
  questions: QuestionItem[];
  /** 到点的时间（0 表示还没到点） */
  pendingSince?: number;
  createdAt: number;
}

export class WebQuestionChannel implements QuestionChannel {
  readonly name = "web";
  private readonly foreground = new Map<string, Foreground>();
  private readonly answerable = new Map<string, Answerable>();
  private readonly waitMs: number;

  constructor(opts: WebQuestionOptions = {}) {
    this.waitMs = Math.max(0, opts.waitMs ?? 120_000);
  }

  async ask(req: QuestionRequest, opts?: { signal?: AbortSignal }): Promise<QuestionOutcome> {
    const signal = opts?.signal;
    if (signal?.aborted) {
      return { kind: "unavailable", reason: "已取消（这一轮在提问之前就被中止了）" };
    }
    // 一次一个批次：两个同时挂起，人不知道先答哪个；模型本来就该一次问完。
    if (this.foreground.size > 0) {
      return {
        kind: "unavailable",
        reason: "已经有一批问题在等待用户回答。等这批回答回来再决定是否还要问",
      };
    }

    this.answerable.set(req.callId, { questions: req.questions, createdAt: Date.now() });

    return new Promise<QuestionOutcome>((resolve) => {
      const fg: Foreground = { resolve };
      this.foreground.set(req.callId, fg);

      if (this.waitMs > 0) {
        fg.timer = setTimeout(() => {
          // 到点：**不销毁问题**，只结束前台等待（投影会把它标成 continued）
          const entry = this.answerable.get(req.callId);
          if (entry) entry.pendingSince = Date.now();
          this.finishForeground(req.callId, { kind: "pending", callId: req.callId });
        }, this.waitMs);
      }

      if (signal) {
        fg.signal = signal;
        fg.onAbort = () => {
          // 取消 = 这一轮死了：兑现"没人回答"，并且**不再允许**回答它
          this.answerable.delete(req.callId);
          this.finishForeground(req.callId, {
            kind: "unavailable",
            reason: "已取消（当前这一轮被中止）",
          });
        };
        signal.addEventListener("abort", fg.onAbort, { once: true });
      }
    });
  }

  /**
   * 用户提交了整理好的一批答案。
   *
   * - 有人在等 → 兑现（`foreground`），答案进工具结果；
   * - 前台已超时但问题还挂着 → `late`，由装配层把答案 steer 成一条 user 消息；
   * - 都没有 → 失败（超时后被清场、或这份答案对不上任何提问）。
   */
  settle(callId: string, answers: AnswerItem[]): QuestionSettleResult {
    if (this.foreground.has(callId)) {
      this.answerable.delete(callId);
      this.finishForeground(callId, { kind: "answered", answers });
      return { ok: true, mode: "foreground" };
    }
    if (this.answerable.has(callId)) {
      this.answerable.delete(callId);
      return { ok: true, mode: "late" };
    }
    return { ok: false, reason: "这个提问已经结束（超时后被关闭，或从未存在）" };
  }

  /** 前台还在等的那批（给排查用；UI 的卡片状态来自日志投影，不来自这里）。 */
  listForeground(): string[] {
    return [...this.foreground.keys()];
  }

  /** 还能答、但前台已经结束的（迟到回答的来源）。 */
  listAnswerable(): Array<{ callId: string; questions: QuestionItem[]; pending: boolean }> {
    return [...this.answerable.entries()].map(([callId, v]) => ({
      callId,
      questions: v.questions,
      pending: v.pendingSince !== undefined,
    }));
  }

  /**
   * 运行结束/取消时清场：把还在 `await` 的前台等待兑现成"没人回答"。
   * **注意不动 `answerable`** —— 已超时的问题仍然可以回答（迟到回答是设计的一部分）。
   */
  cancelAll(reason: string): number {
    const ids = [...this.foreground.keys()];
    for (const id of ids) this.finishForeground(id, { kind: "unavailable", reason });
    return ids.length;
  }

  // ─────────────────────── 内部 ───────────────────────

  private finishForeground(callId: string, outcome: QuestionOutcome): void {
    const fg = this.foreground.get(callId);
    if (!fg) return;
    if (fg.timer) clearTimeout(fg.timer);
    if (fg.signal && fg.onAbort) fg.signal.removeEventListener("abort", fg.onAbort);
    this.foreground.delete(callId);
    fg.resolve(outcome);
  }
}
