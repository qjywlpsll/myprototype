/**
 * LLM 请求重试（阶段 0 · 洞 0.3）—— 第三版（已对照官方 DSH 与 Claude Code 后定版）。
 *
 * ## 一、重试包住哪一段：**整步里的 attempt**
 *
 * 第一版我冻结了一份 `LlmRequest` 重发，对照官方后发现那是错的：
 * 官方在循环里 `while (true)`，每次重试都**重新 prepare 请求**——
 * 因为两次尝试之间可能发生了压缩（surface 变了），冻结的请求会用一个过期的视图。
 *
 * >>> 不变的只有"输入只准入一次"：`isFirst` 为真时才把用户消息写进日志。 <<<
 *
 * 所以驱动器的形状是 `run({attempt, isFirst})`：`isFirst` 由调用方决定"哪些副作用只在第一次做"。
 *
 * ## 二、失败分类：**码表**，不是布尔
 *
 * 第一版我给错误挂了一个 `retryable: boolean`，第二版起改成官方那种**失败码**：
 *
 *   - 码是可观测的（事件、日志、CLI 都能说"因为 RATE_LIMIT 而重试"）；
 *   - 策略按**码集合**配置，而不是散落在各处 if；
 *   - 分类权在适配器（只有它知道 503 和 400 的区别），core 只读 `code`。
 *
 * `PERMANENT_CODES` 是"即使服务器叫我们重试也不重试"的码 —— 凭证/额度/请求格式/上下文超限
 * 这几类重试只会重复失败，还会把"你该改请求"伪装成"服务不稳定"。
 *
 * ## 三、Retry-After 超过上限 → **放弃重试**（不是截断后照重试）
 *
 * 这是对照官方改的。理由：服务端说"等 60 秒"，我们截断成 8 秒就去撞，
 * 撞的是**已知不会成功**的请求；而交互式 CLI 干等 60 秒等于挂死。
 * 两个都不选，选"告诉用户，然后失败"。服务器是唯一知道什么时候能缓过来的角色。
 *
 * ## 四、抖动是 **对称** 的（±jitterRatio）
 *
 * Claude Code 用单向（只加不减），DSH 用对称。选对称是因为它同时打散"同一毫秒一起重试"的
 * 惊群，而单向会把平均等待拉长。差别很小，这里跟官方一致。
 *
 * ## 五、失败 attempt 要**落盘但不上 surface**
 *
 * 由调用方落 `assistant/attempt`（非 surface），这样：
 *   - 日志能解释"这一轮为什么发了好几次请求"；
 *   - 但失败内容**永远不进 derived messages** —— 模型不知道重试存在；
 *   - 断点续跑/事后排查看得到全过程。
 */

/** 失败码（简化自官方的 40+ 码，只留我们真的会遇到的）。 */
export type LlmFailureCode =
  | "EMPTY_RESPONSE"
  | "RATE_LIMIT"
  | "SERVER"
  | "TIMEOUT"
  | "TRANSPORT"
  | "AUTH"
  | "QUOTA"
  | "INVALID_REQUEST"
  | "CONTEXT_WINDOW_EXCEEDED"
  | "ABORTED"
  | "BREAKER_OPEN"
  | "UNKNOWN";

/** 默认可重试的码（官方 `DEFAULT_RETRYABLE_CODES` 一一对应）。 */
export const DEFAULT_RETRYABLE_CODES: readonly LlmFailureCode[] = [
  "EMPTY_RESPONSE",
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
];

/** 无论如何都不重试的码 —— 重试只会重复失败，还会掩盖"该改请求"这个事实。 */
export const PERMANENT_CODES: readonly LlmFailureCode[] = [
  "AUTH",
  "QUOTA",
  "INVALID_REQUEST",
  "CONTEXT_WINDOW_EXCEEDED",
  "ABORTED",
  // 熔断拦下的请求：连发都没发出去，重试没有意义（要等冷却，不是等退避）
  "BREAKER_OPEN",
];

/** 重试策略。语义对齐官方：`maxRetries` 是**首次之后**还能再试几次。 */
export interface RetryPolicy {
  /** 首次请求之后的**重试**次数上限（0 = 不重试）。 */
  maxRetries: number;
  /** 第一次退避的毫秒数，之后每次 ×2。 */
  baseDelayMs: number;
  /** 单次退避上限；也用来判定 provider 的 Retry-After 是否可接受。 */
  maxDelayMs: number;
  /** 抖动比例（对称 ±）。 */
  jitterRatio: number;
  /** 这个策略认可的可重试码。 */
  retryableCodes: readonly LlmFailureCode[];
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 5,
  baseDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
  retryableCodes: DEFAULT_RETRYABLE_CODES,
};

/** 适配器抛的错误可以带这些字段；core 只做鸭子类型读取，不 import adapters。 */
export interface LlmErrorFields {
  /** provider-neutral 失败码（由适配器分类） */
  code?: LlmFailureCode;
  status?: number;
  /** `Retry-After` 换算出的毫秒数 */
  retryAfterMs?: number;
  /** `x-should-retry` 响应头：服务器直接说"要不要重试" */
  shouldRetry?: boolean;
}

/** 一次失败的完整判定结果。 */
export interface LlmFailureInfo {
  code: LlmFailureCode;
  message: string;
  status?: number;
  retryAfterMs?: number;
  /** 是否可重试（已把"永久码"和"服务器否定"算进去） */
  retryable: boolean;
}

/** 放弃重试的原因（会进事件与日志）。 */
export type RetryGiveUpReason = "not-retryable" | "exhausted" | "retry-after-too-long";

/** 把策略补全并做配置期校验（配错了在启动时炸，不能表现成"重试好像没生效"）。 */
export function normalizeRetryPolicy(policy?: Partial<RetryPolicy>): RetryPolicy {
  const merged: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...(policy ?? {}) };
  if (!Number.isInteger(merged.maxRetries) || merged.maxRetries < 0) {
    throw new Error(`重试：maxRetries 必须是 >=0 的整数，收到 ${String(merged.maxRetries)}`);
  }
  if (!Number.isFinite(merged.baseDelayMs) || merged.baseDelayMs <= 0) {
    throw new Error(`重试：baseDelayMs 必须是正数，收到 ${String(merged.baseDelayMs)}`);
  }
  if (!Number.isFinite(merged.maxDelayMs) || merged.maxDelayMs < merged.baseDelayMs) {
    throw new Error(`重试：maxDelayMs 必须 >= baseDelayMs，收到 ${String(merged.maxDelayMs)}`);
  }
  if (!Number.isFinite(merged.jitterRatio) || merged.jitterRatio < 0 || merged.jitterRatio > 1) {
    throw new Error(`重试：jitterRatio 必须在 [0,1]，收到 ${String(merged.jitterRatio)}`);
  }
  if (merged.retryableCodes.length === 0) {
    throw new Error("重试：retryableCodes 不能为空（要关闭请用 maxRetries=0）");
  }
  return merged;
}

/**
 * 判定一次失败的码与可重试性。
 *
 * 优先级：取消 > 适配器给的码 > 网络层兜底 > UNKNOWN。
 * 然后：永久码 / 服务器否定 → 不可重试；服务器肯定 → 可重试；否则看策略的码集合。
 */
export function classifyLlmFailure(err: unknown, policy: RetryPolicy = DEFAULT_RETRY_POLICY): LlmFailureInfo {
  const record = (typeof err === "object" && err !== null ? err : {}) as Record<string, unknown>;
  const message = typeof record.message === "string" ? record.message : String(err);

  // 1. 取消不是失败
  if (isAbortError(err)) {
    return { code: "ABORTED", message: "已取消", retryable: false };
  }

  // 2. 适配器显式给的码优先
  let code: LlmFailureCode | undefined =
    typeof record.code === "string" && isFailureCode(record.code) ? record.code : undefined;

  // 3. 网络层兜底：fetch 抛 TypeError('fetch failed')（真原因在 cause.code），
  //    或包装层直接抛带消息的普通 Error（如 "connect ETIMEDOUT 1.2.3.4:443"）
  if (code === undefined) {
    const cause = (typeof record.cause === "object" && record.cause !== null ? record.cause : {}) as Record<string, unknown>;
    const causeCode = String(cause.code ?? record.code ?? "");
    const networkCodes = /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_\w+|ABORT_ERR)$/;
    const networkMessages =
      /fetch failed|socket hang up|network|timed?[ -]?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_/i;
    code = networkCodes.test(causeCode) || networkMessages.test(message) ? "TRANSPORT" : "UNKNOWN";
  }

  const status = typeof record.status === "number" ? record.status : undefined;
  const retryAfterMs = typeof record.retryAfterMs === "number" ? record.retryAfterMs : undefined;

  // 4. 可重试性：永久码永不放行；服务器否定永不放行；服务器肯定放行；否则查码集合
  let retryable: boolean;
  if (PERMANENT_CODES.includes(code)) retryable = false;
  else if (record.shouldRetry === false) retryable = false;
  else if (record.shouldRetry === true) retryable = true;
  else retryable = policy.retryableCodes.includes(code);

  return {
    code,
    message,
    retryable,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function isFailureCode(value: string): value is LlmFailureCode {
  return (
    DEFAULT_RETRYABLE_CODES.includes(value as LlmFailureCode) ||
    PERMANENT_CODES.includes(value as LlmFailureCode) ||
    value === "UNKNOWN"
  );
}

/**
 * 第 retry 次重试之前的等待时长（retry 从 1 开始）。
 *
 * `Retry-After` 的语义不在这里处理 —— "超上限就放弃"是调用方的决策，
 * 这个函数只负责算"如果等，等多久"。
 */
export function backoffDelay(
  retry: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  failure?: LlmFailureInfo,
  random: () => number = Math.random,
): number {
  if (failure?.retryAfterMs !== undefined && Number.isFinite(failure.retryAfterMs)) {
    return Math.max(0, Math.min(failure.retryAfterMs, policy.maxDelayMs));
  }
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retry - 1));
  const factor = 1 + (random() * 2 - 1) * policy.jitterRatio; // 对称抖动
  return Math.max(0, Math.round(exponential * factor));
}

/** 可取消的等待：取消时立刻 reject，不让用户等完退避。 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      cleanup();
      reject(abortError(signal));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryAttempt<T> {
  /** 第几次尝试（从 1 开始）。 */
  attempt: number;
  /** 是否是第一次尝试 —— 调用方用它决定"哪些副作用只做一次"（比如准入输入）。 */
  isFirst: boolean;
}

export interface RetryScheduledInfo {
  /** 第几次重试（从 1 开始） */
  retry: number;
  maxRetries: number;
  delayMs: number;
  failure: LlmFailureInfo;
  /** 这次失败前已吐给 UI 的字符数（>0 说明显示内容是作废的） */
  discardedChars: number;
}

export interface RetryGiveUpInfo {
  /** 失败的是第几次尝试（1 = 首次请求） */
  attempt: number;
  failure: LlmFailureInfo;
  reason: RetryGiveUpReason;
  /** 针对 retry-after-too-long：服务端要求的等待时长 */
  providerDelayMs?: number;
}

export interface WithRetryOptions<T> {
  /** 一次尝试：prepare（可能重算上下文）+ 请求。`isFirst` 为真时才该做一次性副作用。 */
  run: (info: RetryAttempt<T>) => Promise<T>;
  policy?: RetryPolicy;
  signal?: AbortSignal;
  /** 决定重试、等待之前回调（用来落盘/发事件）。 */
  onRetry?: (info: RetryScheduledInfo) => void;
  /** 等待结束、真正开始下一次尝试之前回调。 */
  onRetryStarted?: (info: { retry: number }) => void;
  /** 放弃重试时回调（还没 throw，先把原因记录下来）。 */
  onGiveUp?: (info: RetryGiveUpInfo) => void;
  /** 读"本次尝试已经吐了多少字符"。 */
  emittedChars?: () => number;
  /** 注入等待实现（测试用）。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 注入随机源（测试用）。 */
  random?: () => number;
}

/**
 * 执行"可重试的尝试序列"。
 *
 * @throws 最后一次失败的错误（原样抛，不包装 —— 保留字段和调用栈）；取消时抛 AbortError。
 */
export async function withRetry<T>(opts: WithRetryOptions<T>): Promise<T> {
  const policy = opts.policy ?? DEFAULT_RETRY_POLICY;
  const wait = opts.sleep ?? sleepAbortable;
  let lastError: unknown;

  for (let attempt = 1; ; attempt++) {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    try {
      return await opts.run({ attempt, isFirst: attempt === 1 });
    } catch (err) {
      lastError = err;
      if (isAbortError(err)) throw err;

      const failure = classifyLlmFailure(err, policy);
      const retried = attempt - 1;

      // ① 不可重试（永久码 / 服务器否定 / 不在策略码集里）
      if (!failure.retryable) {
        opts.onGiveUp?.({ attempt, failure, reason: "not-retryable" });
        throw err;
      }
      // ② 预算用尽
      if (retried >= policy.maxRetries) {
        opts.onGiveUp?.({ attempt, failure, reason: "exhausted" });
        throw err;
      }
      // ③ 服务端要求的等待超过上限：等服务是撞墙，不等是挂死 → 干脆失败
      if (failure.retryAfterMs !== undefined && failure.retryAfterMs > policy.maxDelayMs) {
        opts.onGiveUp?.({
          attempt,
          failure,
          reason: "retry-after-too-long",
          providerDelayMs: failure.retryAfterMs,
        });
        throw err;
      }

      const retry = retried + 1;
      const delayMs = backoffDelay(retry, policy, failure, opts.random);
      opts.onRetry?.({
        retry,
        maxRetries: policy.maxRetries,
        delayMs,
        failure,
        discardedChars: opts.emittedChars?.() ?? 0,
      });
      await wait(delayMs, opts.signal);
      opts.onRetryStarted?.({ retry });
    }
  }

  // 不可达：循环要么 return 要么 throw
  throw lastError;
}

/** 是否是"取消"导致的错误。 */
export function isAbortError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  return (err as { name?: unknown }).name === "AbortError";
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const err = new Error(typeof reason === "string" && reason.length > 0 ? reason : "aborted");
  err.name = "AbortError";
  return err;
}
