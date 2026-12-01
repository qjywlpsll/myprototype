/**
 * Token 计量。
 *
 * 时序矛盾：**压缩必须在发请求之前决定**，而真实 usage 只有请求回来才有。
 * 所以两段式：估算器负责**预测**，真实 usage 负责**校准**。
 *
 * 模型（与官方结构对齐）：
 *
 *     real ≈ toolsTokens + wCJK × 中日韩字符数 + wOther × 其余字符数
 *            └─ 固定 4 字符/token ─┘   └──── 两个系数在线学习 ────┘
 *
 * 为什么把工具 schema 拆出来单独计价：
 * 9 个工具的 schema 是几百 token 的**恒定开销**，摊进字符系数会污染小请求的估算
 * （首轮 msg 很少，schema 却一直在）。拆出来之后：schema 用固定密度，
 * 纯消息部分才用学习系数拟合。这也是官方 `estimateToolsTokens` 的做法。
 *
 * 另一个官方技巧：**envelope 完全相同时直接复用真实 usage**。
 * 同一份 system + tools + messages 重新发一次（重试、无变化重放），
 * 提供方给过的 input_tokens 就是精确值，没必要再估。
 */

import type { Message, Tool, Usage } from "../domain/index.ts";

/** 先验：一个字符多少 token。初值只影响前几步，之后由真实数据接管。 */
const PRIOR_CJK = 1.0;
const PRIOR_OTHER = 1 / 3.6;
/** 岭正则强度（相当于先验的样本权重）。越大越保守。 */
const RIDGE = 20;

const CLAMP_CJK: [number, number] = [0.1, 2.0];
const CLAMP_OTHER: [number, number] = [0.02, 1.0];

/** 工具 schema 的固定密度：官方用 4 字符/token。 */
const TOOL_CHARS_PER_TOKEN = 4;

export interface CharCount {
  cjk: number;
  other: number;
  /** 图片 token 估算（不是字符，按像素算） */
  imageTokens?: number;
}

export interface ContextBreakdown {
  /** 系统提示词（system 角色消息） */
  system: number;
  /** 工具 schema */
  tools: number;
  /** 其余消息 */
  messages: number;
  /** 三者之和 */
  total: number;
}

export interface MeterReport {
  lastInput: number;
  lastOutput: number;
  totalInput: number;
  totalOutput: number;
  peakInput: number;
  /** 学到的每个中日韩字符的 token 成本 */
  wCjk: number;
  /** 学到的每个其余字符的 token 成本 */
  wOther: number;
  /** 真实样本数 */
  samples: number;
  /** envelope 命中复用真实用量的次数 */
  envelopeHits: number;
  /** 累计命中缓存的输入 token（观察用，不影响压力计算） */
  cacheRead: number;
  budget: number;
  /** 上次实测占预算的比例（0-1） */
  pressure: number;
}

export class TokenMeter {
  private readonly budget: number;

  private wCjk = PRIOR_CJK;
  private wOther = PRIOR_OTHER;

  /** 正规方程累积 */
  private sCC = 0;
  private sCA = 0;
  private sAA = 0;
  private sCr = 0;
  private sAr = 0;
  private samples = 0;
  private envelopeHits = 0;
  private totalCacheRead = 0;

  private lastInputTokens = 0;
  private lastOutputTokens = 0;
  private peakInputTokens = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;

  /** 上次成功请求的 envelope 指纹与真实 input，用于"完全相同就复用" */
  private lastEnvelopeSig = 0;
  private lastEnvelopeInput = 0;

  constructor(budget: number) {
    this.budget = Math.max(1, budget);
  }

  get contextBudget(): number {
    return this.budget;
  }

  // ─────────────────────── 工具 schema ───────────────────────

  /** 工具 schema 的固定密度估算。 */
  estimateTools(tools: readonly Tool[]): number {
    if (tools.length === 0) return 0;
    const json = JSON.stringify(
      tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
    );
    return Math.ceil(json.length / TOOL_CHARS_PER_TOKEN) + 4;
  }

  // ─────────────────────── 字符统计 ───────────────────────

  static countChars(messages: Message[]): CharCount {
    let cjk = 0;
    let other = 0;
    /** 图片 token（单独记：它不是字符，按像素估） */
    let imageTokens = 0;
    const scan = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0x2e80 && c <= 0x9fff) cjk++;
        else other++;
      }
    };
    for (const m of messages) {
      for (const b of m.content) {
        if (b.type === "text") scan(b.text);
        else if (b.type === "tool-call") {
          scan(b.name);
          scan(JSON.stringify(b.input));
          other += 12;
        } else if (b.type === "image") {
          // Anthropic 的近似：(宽 × 高) / 750；至少 1
          imageTokens += Math.max(1, Math.ceil((b.image.width * b.image.height) / 750));
        } else {
          scan(b.content);
          other += 12;
        }
      }
    }
    return { cjk, other, imageTokens };
  }

  /** envelope 指纹：system + tools + messages 完全相同才算命中。 */
  static envelopeSignature(messages: Message[], tools: readonly Tool[]): number {
    const payload = JSON.stringify({
      m: messages,
      t: tools.map((x) => [x.name, x.description, x.inputSchema]),
    });
    // FNV-1a，够快也够散
    let h = 0x811c9dc5;
    for (let i = 0; i < payload.length; i++) {
      h ^= payload.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  // ─────────────────────── 预测 ───────────────────────

  /** 纯消息部分的预测（不含工具 schema）。逐消息计价时也用它。 */
  estimate(messages: Message[]): number {
    const { cjk, other, imageTokens } = TokenMeter.countChars(messages);
    return Math.max(1, Math.ceil(this.wCjk * cjk + this.wOther * other + (imageTokens ?? 0)));
  }

  /**
   * 上下文压力：请求总规模。
   *
   * 优先级：envelope 完全相同 → 直接用真实值；否则取"预测（含 tools）"与"上次实测"的较大值。
   * 实测一定早于当前（日志只增不减），所以它是下界，取大保证不漏压。
   */
  pressure(messages: Message[], tools: readonly Tool[] = [], signature?: number): number {
    if (signature !== undefined && signature === this.lastEnvelopeSig && this.lastEnvelopeInput > 0) {
      this.envelopeHits++; // 完全相同的 envelope：真实值直接可用，无需估算
      return this.lastEnvelopeInput;
    }
    const predicted = this.estimateTools(tools) + this.estimate(messages);
    return Math.max(predicted, this.lastInputTokens);
  }

  /** 上下文构成（诊断用，不是计费）。 */
  breakdown(messages: Message[], tools: readonly Tool[] = []): ContextBreakdown {
    let system = 0;
    let rest = 0;
    for (const m of messages) {
      const v = this.estimate([m]);
      if (m.role === "system") system += v;
      else rest += v;
    }
    const toolsTokens = this.estimateTools(tools);
    return { system, tools: toolsTokens, messages: rest, total: system + toolsTokens + rest };
  }

  // ─────────────────────── 真实用量回填 ───────────────────────

  /**
   * 学习"每个字符多少 token"。
   *
   * 关键：先**扣掉工具 schema 的估算开销**再拟合，否则 schema 的恒定开销
   * 会被摊进字符系数，导致小请求估得离谱。
   */
  observe(
    usage: Usage,
    requestChars: CharCount,
    opts: { toolsEstimate?: number; signature?: number } = {},
  ): void {
    this.lastInputTokens = usage.input;
    this.lastOutputTokens = usage.output;
    this.totalInputTokens += usage.input;
    this.totalOutputTokens += usage.output;
    this.peakInputTokens = Math.max(this.peakInputTokens, usage.input);

    if (opts.signature !== undefined) {
      this.lastEnvelopeSig = opts.signature;
      this.lastEnvelopeInput = usage.input;
    }

    const { cjk, other } = requestChars;
    if (usage.input <= 0 || cjk + other === 0) return;

    // 扣掉工具 schema 的固定部分，剩下的才是"字符 → token"关系的样本
    const real = Math.max(1, usage.input - (opts.toolsEstimate ?? 0));

    const priorPred = PRIOR_CJK * cjk + PRIOR_OTHER * other;
    if (real > priorPred * 10 || real < priorPred * 0.05) return; // 拒绝离群样本

    this.sCC += cjk * cjk;
    this.sCA += cjk * other;
    this.sAA += other * other;
    this.sCr += cjk * real;
    this.sAr += other * real;
    this.samples++;

    this.solve();
  }

  /** 解 (S + λI) w = s + λ w₀ 这个 2×2 系统。 */
  private solve(): void {
    const a11 = this.sCC + RIDGE;
    const a12 = this.sCA;
    const a22 = this.sAA + RIDGE;
    const b1 = this.sCr + RIDGE * PRIOR_CJK;
    const b2 = this.sAr + RIDGE * PRIOR_OTHER;

    const det = a11 * a22 - a12 * a12;
    if (Math.abs(det) < 1e-9) return;

    const wCjk = (b1 * a22 - a12 * b2) / det;
    const wOther = (a11 * b2 - a12 * b1) / det;

    if (Number.isFinite(wCjk)) this.wCjk = clamp(wCjk, CLAMP_CJK[0], CLAMP_CJK[1]);
    if (Number.isFinite(wOther)) this.wOther = clamp(wOther, CLAMP_OTHER[0], CLAMP_OTHER[1]);
  }

  /** 上下文刚被缩小（压缩/剪枝）时调用：清掉实测下界与 envelope 锚点。 */
  invalidate(): void {
    this.lastInputTokens = 0;
    this.lastEnvelopeSig = 0;
    this.lastEnvelopeInput = 0;
  }

  report(): MeterReport {
    return {
      lastInput: this.lastInputTokens,
      lastOutput: this.lastOutputTokens,
      totalInput: this.totalInputTokens,
      totalOutput: this.totalOutputTokens,
      peakInput: this.peakInputTokens,
      wCjk: this.wCjk,
      wOther: this.wOther,
      samples: this.samples,
      envelopeHits: this.envelopeHits,
      cacheRead: this.totalCacheRead,
      budget: this.budget,
      pressure: this.lastInputTokens / this.budget,
    };
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
