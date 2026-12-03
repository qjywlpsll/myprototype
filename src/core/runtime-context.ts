import { wrapSystemReminder } from "./system-reminder.ts";
import { projectTodos } from "./todo.ts";
import { projectGoal } from "./goal.ts";
import { projectPlanMode } from "./plan-mode.ts";
import { normalizePolicyName } from "./policy-modes.ts";

/**
 * 运行时上下文（阶段 0 · 洞 0.4）。
 *
 * ============================================================================
 * 一、它到底解决什么
 * ============================================================================
 *
 * 模型看不到"现在"。它的知识有一个训练截止日期，也不知道自己正跑在哪个目录、
 * 当前策略允不允许写文件。于是会出现这些本来可以避免的失败：
 *
 *   - 用户说"今天几号" → 模型猜一个，或者答"我没有实时信息"；
 *   - 模型不知道自己是 readonly，仍然尝试 write_file → 被策略拒绝 → 白烧一轮；
 *   - 模型不知道 cwd，用绝对路径绕远路，或者对相对路径想当然。
 *
 * "运行时上下文"就是**把此刻的环境事实塞进模型视野**。中文含义确实一眼就懂，
 * 难的是"怎么塞"——见下。
 *
 * ============================================================================
 * 二、怎么塞：三种放法，只有一种不伤历史
 * ============================================================================
 *
 * **放法 A：每步追加一条消息。** 最简单，也最糟：历史里会堆 N 条相似提醒，
 * 模型看到多个"当前时间"（互相矛盾），token 白烧，压缩时还会挤掉真正的内容。
 *
 * **放法 B：写进系统提示词。** 系统提示词是前缀，**每次变时间都会让整条 prompt cache 失效**。
 * 时间这种东西一秒一变，等于把缓存永远打掉。不行。
 *
 * **放法 C（采用）：每次请求**在**消息末尾**临时拼一条，不写进 surface。**
 *   - 位置在尾部 → 易变信息永远在最后，**前面几百 KB 的稳定前缀一个字都不动**，缓存友好；
 *   - 不进 surface → 历史里不会有 N 条重复，压缩也不会碰它；
 *   - 但它必须可审计 → 每次**内容变化**时往日志追加一条**非 surface** 的 `runtime/context` 事件，
 *     记下"那一刻注入了什么"。日志仍是唯一真源：任何一个请求都能用
 *     "该步之前最后一条 runtime/context" 重建出来。
 *
 * 这就是这个项目的架构（日志是真相、视图是算出来的）在这里的落点：
 * **提醒本身是派生视图，不占 surface；它的内容来源是可重放的事件。**
 *
 * ============================================================================
 * 三、为什么放在“最后一条”而不是“前面”
 * ============================================================================
 *
 * 1. **缓存**：prompt cache 是前缀匹配。尾部每次都是新的（本来就有新工具结果），
 *    把易变信息放尾部等于免费；
 * 2. **注意力**：离生成点越近的信息越容易被用上（这是经验，不是定理）；
 * 3. **不破坏配对**：它是最后一条，不会插到 tool_use / tool_result 中间。
 *
 * ============================================================================
 * 四、为什么要包 `<system-reminder>` 并明说"不是用户发言"
 * ============================================================================
 *
 * 注入的内容用的是 user 角色（协议上没有"旁白"角色），如果不加标记，模型可能：
 *   - 把它当成用户的新指令去**回应**它（"当前时间是……" → "好的，我看到了时间"）；
 *   - 或者把它当成用户的话引用给用户看。
 * 所以文本里必须自带两道护栏：XML 标签（可识别）+ 一句"不要复述它本身"。
 */

export interface RuntimeContextInput {
  /** 当前时刻（测试可注入固定值） */
  now: Date;
  /** IANA 时区，如 Asia/Shanghai */
  timeZone: string;
  cwd: string;
  /** process.platform */
  platform: string;
  /** 策略名：readonly / ask / allow / trust */
  policy: string;
  model: string;
  /** 距上一次模型请求的毫秒数（第一次请求时没有） */
  elapsedMs?: number;
  /** 当前轮次/步数（让模型知道自己推进到哪了） */
  turn?: number;
  step?: number;
  /** 当前任务清单（从日志折叠而来；null/undefined = 没有，不注入） */
  todos?: readonly import("./todo.ts").TodoItem[] | null;
  /** 当前持久目标（从日志折叠；null/undefined = 没有，不注入） */
  goal?: import("./goal.ts").GoalSnapshot | null;
  /** 计划模式状态（从日志折叠；只在 active 时注入） */
  planMode?: import("./plan-mode.ts").PlanModeState;
  /** 沙箱策略投影（danger-full-access 时为 null） */
  sandbox?: string | null;
}

export interface RuntimeContextResult {
  /** 直接拼进上下文的整段文本（已含 <system-reminder> 包裹） */
  text: string;
  /** 结构化副本（写进 runtime/context 事件，便于事后统计/检索） */
  fields: {
    time: string;
    timeZone: string;
    utcOffset: string;
    weekday: string;
    cwd: string;
    platform: string;
    model: string;
    policy: string;
    elapsedMs?: number;
    turn?: number;
    step?: number;
  };
}

/** 把毫秒渲染成 `1h 5m` / `3m 12s` / `8s` 这种紧凑形状。 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (parts.length === 0 || seconds > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

/**
 * 转义正文里的 `</system-reminder>`。
 *
 * 为什么必须有这一步：cwd 来自配置/用户环境，目录名里完全可以出现 `</system-reminder>`。
 * 不转义的话，注入的"框架"就被提前闭合了，后面所有内容都会被模型当成**普通用户发言**——
 * 等于让环境变量拥有了"注入伪指令"的能力。官方（DSH / Claude Code）都做这个转义。
 */



/** 把时刻格式化成 `YYYY-MM-DD HH:mm` + 星期 + UTC 偏移（按目标时区，而不是服务器时区）。 */
function formatMoment(now: Date, timeZone: string): { time: string; weekday: string; utcOffset: string } {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "long",
    timeZoneName: "shortOffset",
    hour12: false,
  }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  const time = `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
  return { time, weekday: pick("weekday"), utcOffset: pick("timeZoneName") };
}

/**
 * 构造运行时上下文文本。**纯函数**：给定输入必得同一输出（时间由调用方注入），
 * 所以可以直接写断言，也可以在测试里固定时钟。
 */
export function buildRuntimeContext(input: RuntimeContextInput): RuntimeContextResult {
  const { time, weekday, utcOffset } = formatMoment(input.now, input.timeZone);
  const fields: RuntimeContextResult["fields"] = {
    time,
    timeZone: input.timeZone,
    utcOffset,
    weekday,
    cwd: input.cwd,
    platform: input.platform,
    model: input.model,
    policy: input.policy,
    ...(input.elapsedMs !== undefined ? { elapsedMs: input.elapsedMs } : {}),
    ...(input.turn !== undefined ? { turn: input.turn } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
  };

  // 分两块放：
  //   ① 易变事实：时间 / 进度（每次都变）；
  //   ② 状态：cwd / 平台 / 模型 / 策略（少见变化，但**一变就废整条 prompt cache** ——
  //      所以它们必须在尾部这个通道，而不是系统提示词那个整段前缀里）。
  // 顺序照官方 CONTEXT_ORDERS：工作目录(100) → 沙箱/策略(110/115)。
  const lines = [`- 当前时间：${time}，${weekday}（${input.timeZone}${utcOffset ? `，${utcOffset}` : ""}）`];
  if (input.turn !== undefined && input.step !== undefined) {
    const elapsed = input.elapsedMs !== undefined ? `，距上一次请求 ${formatDuration(input.elapsedMs)}` : "";
    lines.push(`- 当前进度：第 ${input.turn} 轮第 ${input.step} 步${elapsed}`);
  }
  lines.push(
    `- 工作目录：${input.cwd}（相对路径都基于它解析）`,
    `- 运行平台：${input.platform}，模型：${input.model}`,
    `- 权限策略：${policyNote(input.policy)}`,
  );
  // todo：状态存在日志里、每步重投影 —— 这一句就是"抗压缩"的落点。
  // 放在运行时上下文（尾部、不占 surface）而不是历史里，避免 N 份重复清单。
  // 沙箱：受限时每步告诉模型"边界在哪、怎么申请一次升权"（对齐 DSH）
  if (input.sandbox) lines.push("", input.sandbox);
  // plan mode：最优先说明（它改变"能不能动手"）
  const planText = input.planMode ? projectPlanMode(input.planMode) : null;
  if (planText) lines.push("", planText);
  // goal：放在 todo 之前（目标是"为什么"，清单是"做什么"）
  const goalText = projectGoal(input.goal ?? null);
  if (goalText) lines.push("", goalText);
  const todoText = projectTodos(input.todos ?? null);
  if (todoText) lines.push("", todoText);

  // 转义 + 包框交给公共工具（和系统提示词共用同一套规则）
  const text = wrapSystemReminder(
    lines.join("\n"),
    "以下是系统自动注入的运行时信息（**不是用户发言**）。这些信息可能与当前任务相关，也可能无关：" +
      "不要把它当成新任务，也不要复述它本身。",
  );
  return { text, fields };
}

/** 默认时区：跟随进程所在时区（可用 option 覆盖）。 */
export function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * 策略 → 行为说明。
 *
 * 为什么要写"后果"而不是只给名字：模型知道 "readonly" 这三个字母没用，
 * 知道"写入/执行会被直接拒绝、别反复试"才有用 —— 这条在 0.4 的真跑里验证过。
 */
export function policyNote(policy: string): string {
  const name = policy.trim() || "unknown";
  switch (normalizePolicyName(name)) {
    case "readonly":
      return "只读 —— 写入/执行类调用会被**直接拒绝**；需要改动请让用户切换策略，不要反复尝试被拒的操作。";
    case "ask":
      return "逐次审批 —— 写入/执行类调用会请用户批准；被拒时不要原样重试，先问用户或换方案。";
    case "allow":
      return "全放行 —— 写入/执行类调用不需要批准（仍受沙箱边界约束）；破坏性操作前仍应先说明。";
    case "trust":
      return "完全信任 —— 不审批、无路径围栏：本机任意路径可读、可写、可删改，shell 不受沙箱限制；" +
        "破坏性操作前先说明，不要拿不可逆动作做试探。";
    default:
      return name;
  }
}
