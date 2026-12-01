/**
 * 重复调用保护（阶段 0 · 洞 0.2）。
 *
 * ## 它防的是什么
 *
 * 模型卡死时最常见的形状不是"报错退出"，而是**用完全相同的参数再调一次同一个工具**：
 * 读文件没读到想要的 → 再读一次；跑命令没看懂输出 → 再跑一次。它不会崩，
 * 只会把预算一步步烧掉，直到 `maxStepsPerTurn` 硬截断——那时已经白烧完了。
 *
 * ## 最重要的一个决定：只提醒，不拦
 *
 * 官方 `guard/repeat-tool-reminder` 的注释写得很直白：**"Observe-and-enrich, never veto"**。
 * 我们照做。理由是"重复"这件事本身不构成错误：
 *
 *   README 说 "先跑测试" → 改代码 → 再跑同一条 `npm test`
 *
 * 这两次调用的参数一模一样，但中间夹着一次 `edit_file`——**链已经断了**，
 * 所以它根本不会触发。真正会触发的是 A A A：中间什么都没干，纯重复。
 *
 * 那为什么连"连续重复"也不拦？因为拦截的代价不对称：
 * 误拦一次正常调用 = 任务直接走错路；漏拦一次重复 = 多烧一两步。
 * 而**警告一次**的成本只有几十个 token。所以这里选"把事实摆给模型，让它自己改"。
 *
 * ## 第二个决定：算"连续"，不算"总数"
 *
 * 只记最后一个调用（key + 次数）。中间插进任何别的工具调用，链就重置。
 * 这样 `read → edit → read → edit` 的正常节奏永远不报警，
 * 只有 A A A A 这种"原地踏步"才会升级。
 *
 * ## 和官方的差异
 *
 * | | 官方 | 本项目 |
 * |---|---|---|
 * | 挂载点 | `tools/post-execute` 瀑布钩子 | 循环派发处（`stepOnce` 的工具循环） |
 * | 注入形态 | `additionalContexts`（下一步的附加上下文） | 追加一条 `developer/message` 事件 |
 * | 计数时机 | 工具**执行后**（含被拒的调用） | 派发时（同样含被拒的调用） |
 * | 重置时机 | `agent/pre-step` 收到真实用户消息 | `run()`（一次真实用户输入） |
 * | 阈值配置 | `[3,5,8]`，空数组**抛错** | 默认 `[3,5,8]`；空数组 = 显式关闭 |
 *
 * 最后一条是故意偏离的：官方的"fail loud"是对的，但我们要能跑"有/没有它"的对照实验，
 * 所以留一个显式的关闭开关（`[]`）。非法值仍然 fail loud。
 */

/** 默认阈值：第 3 次给温和提醒，第 5、8 次给带完整参数的详细提醒。 */
export const DEFAULT_REPEAT_THRESHOLDS: readonly number[] = [3, 5, 8];

/** 详细提醒里最多引用多少字符的参数（检测始终用完整参数）。 */
export const DEFAULT_PREVIEW_CHARS = 500;

export interface RepeatGuardOptions {
  /** 触发提醒的连续次数，升序、>=2、不重复。传 `[]` 表示关闭。 */
  thresholds?: readonly number[];
  /** 详细提醒里参数预览的最大字符数，默认 500。 */
  previewChars?: number;
}

/** 链：上一次被跟踪调用的身份 + 连续次数。 */
export interface RepeatChain {
  key: string;
  count: number;
}

/** 命中阈值时返回的提醒（结构化，便于 CLI/Web 只渲染不解析文本）。 */
export interface RepeatReminder {
  tool: string;
  count: number;
  kind: "gentle" | "detailed";
  text: string;
}

/**
 * 校验阈值配置，**在配置期就失败**。
 *
 * 和 K 剪枝上界那条经验一样：配置错了要在启动时炸，不能等到运行时表现成
 * "保护好像没生效"——那种 bug 没人查得出来。
 */
export function normalizeThresholds(values: readonly number[] | undefined): number[] {
  if (values === undefined) return [...DEFAULT_REPEAT_THRESHOLDS];
  if (values.length === 0) return []; // 显式关闭
  for (const v of values) {
    if (!Number.isInteger(v) || v < 2) {
      throw new Error(`重复调用保护：阈值必须是 >=2 的整数，收到 ${String(v)}`);
    }
  }
  if (new Set(values).size !== values.length) {
    throw new Error(`重复调用保护：阈值不能重复，收到 ${JSON.stringify(values)}`);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * 一个 agent 一条链。
 *
 * 为什么每个 Agent 一条：子代理有自己的循环和自己的预算，父级的重复跟它无关。
 * 官方用 `WeakMap<Agent, Chain>` 达到同样效果；这里是每个 Agent 自己持有一个实例，
 * 生命周期天然对齐（agent 没了，守卫也就没了）。
 */
export class RepeatGuard {
  private readonly thresholds: number[];
  private readonly thresholdSet: Set<number>;
  private readonly previewChars: number;
  private chain: RepeatChain | undefined;

  constructor(opts: RepeatGuardOptions = {}) {
    this.thresholds = normalizeThresholds(opts.thresholds);
    this.thresholdSet = new Set(this.thresholds);
    this.previewChars = Math.max(1, Math.trunc(opts.previewChars ?? DEFAULT_PREVIEW_CHARS));
  }

  get enabled(): boolean {
    return this.thresholds.length > 0;
  }

  /** 当前链长度（观测/测试用）。 */
  get depth(): number {
    return this.chain?.count ?? 0;
  }

  /**
   * 观察一次模型发起的调用。
   *
   * @returns 命中阈值时返回提醒（含渲染好的文本）；否则 undefined。
   */
  observe(toolName: string, input: unknown): RepeatReminder | undefined {
    if (!this.enabled) return undefined;

    const canonical = canonicalize(input);
    const key = JSON.stringify([toolName, canonical]);
    const count = this.chain?.key === key ? this.chain.count + 1 : 1;
    this.chain = { key, count };

    if (!this.thresholdSet.has(count)) return undefined;
    const gentle = count === this.thresholds[0];
    return {
      tool: toolName,
      count,
      kind: gentle ? "gentle" : "detailed",
      text: gentle ? this.gentle(count) : this.detailed(toolName, count, canonical),
    };
  }

  /** 换了一轮真实用户输入：重复不再成立（跨过用户插话的重复不是死循环）。 */
  reset(): void {
    this.chain = undefined;
  }

  /**
   * 温和提醒：只讲事实 + 一个方向，不复述参数。
   *
   * 第一次命中时模型多半只是"没注意到"，不需要把它的参数再念一遍给它看。
   */
  private gentle(count: number): string {
    return (
      `[循环保护] 你已经连续 ${count} 次用完全相同的参数调用同一个工具。\n` +
      `重复不会带来新信息：请先读上面的结果，确认任务是否真的还没完成。\n` +
      `如果还没完成，换一个方法或换一组参数，不要原样再调一次。\n` +
      `（这些调用都已执行，结果在上面的工具结果里。）`
    );
  }

  /** 详细提醒：点名工具、次数、完整参数（截断），并给出三条出路。 */
  private detailed(toolName: string, count: number, canonical: string): string {
    return (
      `[循环保护] 检测到原地踏圈，已连续 ${count} 次：\n` +
      `- 工具：${toolName}\n` +
      `- 参数：${preview(canonical, this.previewChars)}\n` +
      `这些重复没有推进任务。不要再拿这组参数调这个工具；\n` +
      `请从下面三条里选一条：① 换参数重试；② 换工具/换思路；\n` +
      `③ 如果证据已经足够，直接给出结论收尾。\n` +
      `（这些调用都已执行，结果在上面的工具结果里。）`
    );
  }
}

/**
 * 参数规范化：**深度键排序**后再 stringify。
 *
 * 为什么必须排序：`{"path":"a","limit":1}` 和 `{"limit":1,"path":"a"}` 在 JSON 里
 * 是两个字符串，但对工具来说是同一次调用。不排序的话，模型只要换了键的顺序
 * 就能绕过保护——而它恰恰经常换。
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = sortDeep(src[key]);
    return out;
  }
  return value;
}

/** 参数预览：截断并标注省略了多少字符；**检测永远用完整字符串**。 */
function preview(canonical: string, cap: number): string {
  if (canonical.length <= cap) return canonical;
  return `${canonical.slice(0, cap)}…（另有 ${canonical.length - cap} 字符未显示）`;
}
