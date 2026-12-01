/**
 * 熔断器（课件七层第 4 层：Supervisor 连续失败熔断）。
 *
 * ## 它和重试的分工
 *
 * | | 管什么 | 粒度 |
 * |---|---|---|
 * | 重试（`retry.ts`） | **这一次**请求要不要再试一次 | 一次尝试 |
 * | 熔断（本文件） | 这个下游**现在还值不值得打** | 跨步骤 / 跨调用 |
 *
 * 两次是正交的：重试把预算用光只说明"这次失败"，熔断数的是**连续**失败 ——
 * 连续 N 次之后干脆不再发请求，等冷却结束放一个探针（半开）。
 * 没有熔断的话，下游已经躺平了，系统还会一次次把流量灌进去（每次都要付超时/退避的代价）。
 *
 * ## 为什么不做"单探针互斥"
 *
 * 成熟实现会在半开状态只放一个探针（其它调用直接拒绝），要配一个租约/令牌。
 * 我们这里**调用是串行的**（一个 agent 一步一个请求；MCP 工具默认独占），
 * 并发面根本不存在，加互斥只会多一个"探针永远不归还"的坑。
 * 所以冷却到了就放行 —— 代价是遇到并发时可能同时放几个探针，记在这里，不假装。
 *
 * ## 计数的语义
 *
 * `recordSuccess()` 清零；`recordFailure()` 加一；到阈值就打开。
 * **只该由"下游真的坏了"的失败来计数** —— 参数错、业务错误不算（那会让熔断变成误报机器）。
 * 调用方负责选：LLM 侧只数可重试码，MCP 侧只数传输层失败。
 */

export type BreakerState = "closed" | "open" | "half-open";

export interface BreakerOptions {
  /** 名字（事件/日志里用，例如 `llm` 或 `mcp:playwright`） */
  name: string;
  /** 连续失败多少次打开；0 = 永不打开（功能关闭） */
  failureThreshold: number;
  /** 打开后多久允许重试（毫秒）；服务端给了 `Retry-After` 时取两者较大值 */
  cooldownMs: number;
  /** 冷却上限（毫秒）：服务器要求等一小时，也不能真的锁一小时 */
  maxCooldownMs?: number;
  /** 可注入时钟（测试用；默认 `Date.now`） */
  now?: () => number;
}

export interface BreakerSnapshot {
  name: string;
  state: BreakerState;
  /** 当前连续失败数（打开后保持不动，直到成功清零） */
  failures: number;
  threshold: number;
  cooldownMs: number;
  /** 打开的时刻（毫秒时间戳）；从未打开则没有 */
  openedAt?: number;
  /** `open` 状态下还剩多久解冻（毫秒）；其它状态为 0 */
  remainingMs: number;
  /** 一共打开过几次（观测用：反复打开说明下游在抖） */
  trips: number;
}

export class Breaker {
  private readonly name: string;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly clock: () => number;

  private failures = 0;
  private openedAt: number | undefined;
  /** 本次打开实际用的冷却（可能是 Retry-After 抬高的那份） */
  private openCooldownMs = 0;
  private trips = 0;

  constructor(opts: BreakerOptions) {
    this.name = opts.name;
    this.threshold = Math.max(0, Math.floor(opts.failureThreshold));
    this.cooldownMs = Math.max(0, Math.floor(opts.cooldownMs));
    this.maxCooldownMs = Math.max(this.cooldownMs, Math.floor(opts.maxCooldownMs ?? 5 * 60_000));
    this.clock = opts.now ?? (() => Date.now());
  }

  /** 本次打开该关多久：服务器说了算（Retry-After），但夹在 [基线, 上限] 之间。 */
  private cooldownFor(retryAfterMs?: number): number {
    const asked =
      typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.floor(retryAfterMs)
        : 0;
    return Math.min(this.maxCooldownMs, Math.max(this.cooldownMs, asked));
  }

  private activeCooldown(): number {
    return this.openedAt === undefined ? this.cooldownMs : this.openCooldownMs;
  }

  /**
   * 这次调用能不能放行？
   *
   * - `closed`：放行；
   * - `open` 且没到冷却：**拒绝**（调用方应直接失败，不要再打下游）；
   * - 冷却到了（`half-open`）：放行 —— 这一次就是探针。
   */
  canPass(): boolean {
    if (this.threshold === 0) return true;
    if (this.openedAt === undefined) return true;
    return this.clock() - this.openedAt >= this.activeCooldown();
  }

  state(): BreakerState {
    if (this.threshold === 0 || this.openedAt === undefined) return "closed";
    return this.clock() - this.openedAt >= this.activeCooldown() ? "half-open" : "open";
  }

  /** 下游恢复正常：清零并闭合。 */
  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = undefined;
    this.openCooldownMs = 0;
  }

  /**
   * 下游又失败了一次。
   *
   * `retryAfterMs` 来自 `Retry-After`：服务器明确说了"多久后再来"时，
   * 用它替代我们拍的固定冷却（取较大值，且不超过 `maxCooldownMs`）。
   * 固定值只是猜的，服务器的 reset 时刻才是事实。
   */
  recordFailure(retryAfterMs?: number): void {
    if (this.threshold === 0) return;
    if (this.openedAt !== undefined) {
      // 半开状态下探针也失败了：重新计时（不叠加 failures，它已经 >= 阈值）
      this.openedAt = this.clock();
      this.openCooldownMs = this.cooldownFor(retryAfterMs);
      return;
    }
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.openedAt = this.clock();
      this.openCooldownMs = this.cooldownFor(retryAfterMs);
      this.trips += 1;
    }
  }

  snapshot(): BreakerSnapshot {
    const state = this.state();
    const openedAt = this.openedAt;
    const cooldown = this.activeCooldown();
    return {
      name: this.name,
      state,
      failures: this.failures,
      threshold: this.threshold,
      cooldownMs: cooldown,
      ...(openedAt !== undefined ? { openedAt } : {}),
      remainingMs: state === "open" && openedAt !== undefined ? Math.max(0, cooldown - (this.clock() - openedAt)) : 0,
      trips: this.trips,
    };
  }
}

/** 一个永远闭合的熔断器（关闭功能 / 测试默认用）。 */
export function disabledBreaker(name = "llm"): Breaker {
  return new Breaker({ name, failureThreshold: 0, cooldownMs: 0 });
}
