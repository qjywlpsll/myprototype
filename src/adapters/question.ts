/**
 * CLI 的提问通道（阻塞式）。
 *
 * `ask_user` 的 `run()` 会 `await` 这里的 promise —— 循环真的停在那里等人打字，
 * 和 `policy=ask` 的审批是同一种"挂起"形状；区别只在返回值：审批给是/否，提问给结构化答案。
 *
 * ## 为什么 CLI 不设前台超时
 *
 * "前台窗口"存在的理由是**页面可能已经关了**。终端不一样：人就在那儿，程序停下来等是
 * 符合直觉的（而且 `Ctrl+C` 随时能打断）。所以这里传 `waitMs: 0`（一直等），
 * 那份"到点转 pending"的语义只在 Web 通道上成立。
 *
 * ## 三条必须守住的语义
 *
 * | 情况 | 返回 | 为什么不能含糊 |
 * |---|---|---|
 * | 某题直接回车 | 该题 `selected: []`（**跳过**） | 空串当答案，模型会以为用户说了"随便" |
 * | Ctrl+C / 取消 | `unavailable`（整批作废） | 不兑现 promise，这一轮永远挂着，进程也退不掉 |
 * | 不是交互终端 | `unavailable`（"没有人能回答"） | 自动编一个答案比不回答更糟：模型会当真 |
 */

import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { abortReason } from "../core/loop.ts";
import type {
  AnswerItem,
  QuestionChannel,
  QuestionItem,
  QuestionOption,
  QuestionOutcome,
  QuestionRequest,
  QuestionSettleResult,
} from "../domain/index.ts";

export interface StdinQuestionOptions {
  /** 是否真有交互终端；默认按 `process.stdin.isTTY` 推断 */
  interactive?: boolean;
  /** 测试/冒烟用：替换真正的终端读取（返回值是用户输入的一行） */
  readLine?: (prompt: string) => Promise<string>;
  /** 打印问题的出口，默认 stdout（测试里可以抓走） */
  write?: (text: string) => void;
}

/**
 * 把一行输入解释成某道题的回答。
 *
 * - `1,3` / `1 3` / `1、3` → 选中第 1、3 个选项（多选）
 * - `2` → 选中第 2 个
 * - 其它文字 → `custom`（自由作答）
 * - 空行 → 跳过这道题
 *
 * 序号越界**不**当作选择（当作自由文本）：模型给的是 label，人给的是位置，
 * 越界说明人想说的不是选项。
 */
export function interpretAnswer(text: string, question: QuestionItem): AnswerItem {
  const raw = text.trim();
  if (!raw) return { id: question.id, selected: [] };

  const options: QuestionOption[] = question.options ?? [];
  if (options.length > 0) {
    const parts = raw.split(/[,，、\s]+/).filter(Boolean);
    const picked: string[] = [];
    let allNumeric = true;
    for (const part of parts) {
      if (!/^\d+$/.test(part)) {
        allNumeric = false;
        break;
      }
      const hit = options[Number(part) - 1];
      if (!hit) {
        allNumeric = false;
        break;
      }
      if (!picked.includes(hit.label)) picked.push(hit.label);
    }
    if (allNumeric && picked.length > 0) {
      // 单选时只认第一个：用户敲了 "1,3" 但题目是单选，不能让答案非法
      return { id: question.id, selected: question.multiSelect ? picked : picked.slice(0, 1) };
    }
    const exact = options.find((o) => o.label === raw);
    if (exact) return { id: question.id, selected: [exact.label] };
  }
  return { id: question.id, selected: [], custom: raw };
}

/** 终端里怎么把一批问题摆给人看（选项带序号，方便只敲数字）。 */
export function formatQuestionBlock(questions: readonly QuestionItem[], index: number): string {
  const q = questions[index];
  const lines: string[] = [];
  const tag = `第 ${index + 1}/${questions.length} 题`;
  lines.push(`  ┌─ 模型在向你提问 · ${tag}${q.header ? ` · ${q.header}` : ""} ─────────`);
  for (const line of q.question.split(/\r?\n/)) lines.push(`  │ ${line}`);
  if (q.options?.length) {
    q.options.forEach((o, i) => {
      lines.push(`  │   ${i + 1}) ${o.label}${o.description ? ` —— ${o.description}` : ""}`);
    });
  }
  if (q.detail) for (const line of q.detail.split(/\r?\n/)) lines.push(`  │ ${line}`);
  lines.push("  └──────────────────────────────────────");
  return lines.join("\n") + "\n";
}

/** 每题之后的输入提示：多选/单选/开放问题说法不同。 */
export function promptFor(question: QuestionItem): string {
  if (question.options?.length) {
    return question.multiSelect
      ? "  回答（序号，多个用逗号；回车 = 跳过这一题）："
      : "  回答（序号，或直接输入原文；回车 = 跳过这一题）：";
  }
  return "  回答（直接输入；回车 = 跳过这一题）：";
}

export class StdinQuestionChannel implements QuestionChannel {
  readonly name = "cli";
  private readonly interactive: boolean;
  private readonly readLine?: (prompt: string) => Promise<string>;
  private readonly write: (text: string) => void;
  private rl?: readline.Interface;

  constructor(opts: StdinQuestionOptions = {}) {
    this.interactive = opts.interactive ?? Boolean(stdin.isTTY);
    this.readLine = opts.readLine;
    this.write = opts.write ?? ((text) => void stdout.write(text));
  }

  async ask(req: QuestionRequest, opts?: { signal?: AbortSignal }): Promise<QuestionOutcome> {
    if (!this.interactive) {
      return {
        kind: "unavailable",
        reason: "当前没有交互式终端（stdin 不是 TTY），没有人能回答这个问题",
      };
    }

    const signal = opts?.signal;
    if (signal?.aborted) {
      return { kind: "unavailable", reason: `已取消（${abortReason(signal)}）` };
    }

    const read = this.readLine ?? ((prompt: string) => this.defaultRead(prompt));

    /** 一次读一行，并且能被取消打断。返回 undefined 表示被取消。 */
    const readOne = (prompt: string): Promise<string | undefined> =>
      new Promise<string | undefined>((resolve) => {
        let done = false;
        const finish = (v: string | undefined): void => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(v);
        };
        const onAbort = (): void => {
          finish(undefined);
          this.close();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        read(prompt)
          .then((line) => finish(line))
          .catch(() => finish(undefined));
      });

    const answers: AnswerItem[] = [];
    for (let i = 0; i < req.questions.length; i++) {
      this.write(formatQuestionBlock(req.questions, i));
      const line = await readOne(promptFor(req.questions[i]));
      if (line === undefined) {
        return { kind: "unavailable", reason: `已取消（${signal ? abortReason(signal) : "输入被关闭"}）` };
      }
      answers.push(interpretAnswer(line, req.questions[i]));
    }
    return { kind: "answered", answers };
  }

  /** CLI 是阻塞式：没有"前台超时"，所以永远没有迟到回答可收。 */
  settle(): QuestionSettleResult {
    return { ok: false, reason: "CLI 通道是阻塞式等待，没有超时后仍可回答的问题" };
  }

  cancelAll(): number {
    return 0;
  }

  /** 取一行。接口只在第一次用时创建（非 TTY 时根本走不到这里）。 */
  private defaultRead(prompt: string): Promise<string> {
    this.rl ??= readline.createInterface({ input: stdin, output: stdout });
    return this.rl.question(prompt);
  }

  close(): void {
    this.rl?.close();
    this.rl = undefined;
  }
}
