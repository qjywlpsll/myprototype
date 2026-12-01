/**
 * 进程级兜底（课件七层里第 6 层「应用级异常盾牌」的进程版本）。
 *
 * ## 为什么需要它
 *
 * 工具层已经"永不 throw"、Web 每个 handler 也都有 try/catch，但**漏网的一定会有**：
 * 定时器回调、事件监听、忘了 await 的 Promise、第三方库里的异步分支。
 * Node 对未处理的 rejection 默认行为是**直接退出进程**——在 Web 模式下，
 * 这等于一个孤立的异步错误把所有会话一起带走。
 *
 * ## 为什么不在兜底里 exit
 *
 * 这是本机单进程 harness：进程一死，正在跑的会话、审批、子代理全没了。
 * 所以策略是 **"记下来 + 中止当前这一轮，但不杀进程"**：
 *   - 日志里留得下证据（日志是真源，不能因为异常而没有尾巴）；
 *   - 用户下一次输入还能继续用（CLI），页面也还能重连（Web）。
 * 代价要说清：`uncaughtException` 之后进程状态已经不是"干净"的，
 * 所以真正的修复仍然要回到那条异常本身，**兜底不是免死金牌**。
 *
 * ## 限流
 *
 * 一个在 hot loop 里抛的异常会刷屏（也可能把日志撑爆）。
 * 同一条消息前 3 次照打，之后只计数，收尾时一并报告。
 */

export type FatalKind = "uncaughtException" | "unhandledRejection";

export interface ProcessGuardOptions {
  /**
   * 收到未捕获异常时做什么（记事件、广播、中止当前这一轮）。
   * 实现里**不要再 throw** —— 兜底里再抛就没人接了。
   */
  onFatal: (err: Error, kind: FatalKind) => void;
  /** 打一行给人看的日志；默认 `console.error`。 */
  log?: (line: string) => void;
}

/** 同一条异常最多打印几次，之后只计数。 */
const MAX_LOGS_PER_MESSAGE = 3;

/** 把任意 throw 出来的东西规整成 Error。 */
function toError(raw: unknown): Error {
  if (raw instanceof Error) return raw;
  if (typeof raw === "string") return new Error(raw);
  try {
    return new Error(JSON.stringify(raw));
  } catch {
    return new Error(String(raw));
  }
}

/**
 * 装上进程级兜底。
 *
 * 返回值里 `handle` 是**同一个**上报函数（不是副本）—— 这样测试可以直接喂异常，
 * 不用 `process.emit`：`node --test` 自己也挂着 `unhandledRejection` 监听，
 * 手动 emit 会连它一起触发，测出来的东西就不是我们的了。
 */
export interface ProcessGuards {
  /** 卸载（测试用；进程里通常装一次就不卸）。 */
  uninstall(): void;
  /** 直接上报一条致命错误（测试/兜底内部使用）。 */
  handle(kind: FatalKind, raw: unknown): void;
}

export function installProcessGuards(opts: ProcessGuardOptions): ProcessGuards {
  const log = opts.log ?? ((line: string) => console.error(line));
  const seen = new Map<string, number>();

  const handle = (kind: FatalKind, raw: unknown): void => {
    const err = toError(raw);
    const count = (seen.get(err.message) ?? 0) + 1;
    seen.set(err.message, count);
    if (count <= MAX_LOGS_PER_MESSAGE) {
      log(`[${kind}] 已被进程级兜底拦下（不会杀进程）：\n${err.stack ?? err.message}`);
      if (count === MAX_LOGS_PER_MESSAGE) log("[兜底] 同一条异常再出现将只计数。");
    }
    try {
      opts.onFatal(err, kind);
    } catch {
      // 兜底本身失败只能放弃：再抛出去就是真正的进程崩溃。
    }
  };

  const onUncaught = (err: unknown): void => handle("uncaughtException", err);
  const onRejection = (reason: unknown): void => handle("unhandledRejection", reason);

  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onRejection);

  return {
    handle,
    uninstall() {
      process.removeListener("uncaughtException", onUncaught);
      process.removeListener("unhandledRejection", onRejection);
    },
  };
}
