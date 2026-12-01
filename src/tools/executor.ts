/**
 * 工具执行器（dispatch 层）。
 *
 * 这一层解决的是"一条 assistant 消息里并列 N 个 tool_call"怎么跑：
 *
 *   1. 只有显式 isConcurrencySafe() === true 的调用可以并发；
 *   2. 独占调用形成**排序屏障** —— 它跑的时候兄弟调用不能插进来；
 *   3. 并发上限 maxParallelToolCalls（默认 10，1 表示完全串行）；
 *   4. **结果按模型给出的顺序返回，不按完成顺序** —— 保证历史可复现。
 *
 * 第 4 条最关键：日志是唯一真源，如果结果按完成顺序落盘，
 * 同一份输入就会产生不同的历史，重放必然失败。
 */

import type { Block, Emit, ToolHost, ToolRunner } from "../domain/index.ts";
import type { ToolContext } from "../domain/index.ts";

export interface ExecutorOptions {
  /** 并发上限，默认 10；1 = 串行。 */
  maxParallelToolCalls?: number;
  emit?: Emit;
  /** 单次调用超时（毫秒），0/undefined 表示不限制。 */
  timeoutMs?: number;
}

type ToolCall = Extract<Block, { type: "tool-call" }>;
type ToolResult = Extract<Block, { type: "tool-result" }>;

export class ToolExecutor implements ToolRunner {
  private readonly host: ToolHost;
  private readonly limit: number;
  private readonly emit?: Emit;
  private readonly timeoutMs: number;

  constructor(host: ToolHost, opts: ExecutorOptions = {}) {
    this.host = host;
    this.limit = Math.max(1, opts.maxParallelToolCalls ?? 10);
    this.emit = opts.emit;
    this.timeoutMs = Math.max(0, opts.timeoutMs ?? 0);
  }

  async execute(calls: ToolCall[], ctx: ToolContext): Promise<ToolResult[]> {
    // 结果按 index 落位 —— 顺序天然与模型给出的一致
    const results: ToolResult[] = new Array(calls.length);
    const inFlight = new Set<Promise<void>>();
    let doneOrder = 0;

    let parallel = 0;
    let exclusive = 0;
    for (const call of calls) {
      if (this.isSafe(call)) parallel++;
      else exclusive++;
    }
    this.emit?.("tool/dispatch", {
      total: calls.length,
      parallel,
      exclusive,
      limit: this.limit,
    });

    const start = (call: ToolCall, index: number): void => {
      let p: Promise<void>;
      p = (async () => {
        const t0 = Date.now();
        const outcome = await this.runOne(call, ctx);
        const ms = Date.now() - t0;
        doneOrder++;
        results[index] = {
          type: "tool-result",
          toolCallId: call.id,
          content: outcome.content,
          ...(outcome.isError ? { isError: true } : {}),
          // 工具返回的图片元数据必须原样带出去：这里重组 outcome 时漏一个字段，
          // 图片就在"工具 → 批次 → 日志"的边界上消失了（截图只剩一行文字说明）。
          ...(outcome.images && outcome.images.length > 0 ? { images: outcome.images } : {}),
        };
        this.emit?.("tool/finish", { index, name: call.name, ms, doneOrder, concurrent: inFlight.size });
      })().finally(() => {
        inFlight.delete(p);
      });
      inFlight.add(p);
    };

    const drain = async (): Promise<void> => {
      while (inFlight.size > 0) await Promise.race([...inFlight]);
    };

    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      if (this.isSafe(call)) {
        // 滚动池：满了就等最早完成的一个
        while (inFlight.size >= this.limit) await Promise.race([...inFlight]);
        start(call, i);
      } else {
        // 独占屏障：先等所有在飞的跑完，再单独跑它
        await drain();
        start(call, i);
        await drain();
      }
    }

    await drain();
    return results;
  }

  /** 默认不安全：只有显式 true 才算并发安全。 */
  private isSafe(call: ToolCall): boolean {
    const tool = this.host.get(call.name);
    if (!tool?.isConcurrencySafe) return false;
    try {
      return tool.isConcurrencySafe(call.input) === true;
    } catch {
      return false;
    }
  }

  private async runOne(
    call: ToolCall,
    ctx: ToolContext,
  ): Promise<{ content: string; isError?: boolean; images?: import("../domain/index.ts").ImageMeta[] }> {
    // 每个调用拿一份**自己的** ctx：批次共享的那份没有 callId，
    // 而工具（ask_user / 未来的 plan-review）要靠 callId 把日志里的调用和外部状态对上号。
    const exec = this.host.execute(call.name, call.input, { ...ctx, callId: call.id });
    if (this.timeoutMs <= 0) return exec;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ content: string; isError: boolean }>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          content: `错误：工具调用超时（${this.timeoutMs}ms）已被放弃。`,
          isError: true,
        });
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([exec, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
