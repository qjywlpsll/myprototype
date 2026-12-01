/**
 * 事件渲染器。
 *
 * 关键约束：**可能有多个 agent 同时往同一个 stdout 写**（父级 + 子代理）。
 * 所以：
 *  1. 只有根 agent 的文本做逐字流式；子代理的文本整条打印 —— 否则两路流会交织成乱码。
 *  2. 子代理的每一行都带 [名字] 前缀，保证输出再交叉也能归因。
 *  3. 批次计数按 agent 分开记。
 */

import type { Emit } from "../domain/index.ts";

const isTTY = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = paint("2");
const bold = paint("1");
const cyan = paint("36");
const green = paint("32");
const red = paint("31");
const yellow = paint("33");
const magenta = paint("35");
const blue = paint("34");

export interface TraceOptions {
  stream: boolean;
  toolOutput: boolean;
  thinking?: boolean;
}

export function createTrace(opts: TraceOptions): { emit: Emit } {
  let streaming = false;
  /** 每个 agent 当前的批次大小（决定要不要打印完成顺序） */
  const batchTotals = new Map<string, number>();
  /** 当前活跃的子代理数：>0 时关掉根 agent 的逐字流式，避免输出被打断 */
  let subagentsActive = 0;

  const who = (data: Record<string, unknown>): string =>
    data.agent ? magenta(`[${data.agent}] `) : "";

  const key = (data: Record<string, unknown>): string => String(data.agent ?? "lead");

  const newline = () => {
    if (streaming) {
      process.stdout.write("\n");
      streaming = false;
    }
  };

  const emit: Emit = (type, data) => {
    const tag = who(data);

    switch (type) {
      case "turn/start":
        newline();
        process.stdout.write(`\n${bold(cyan(`━━ turn ${data.turn} `))}${tag}${dim("━".repeat(30))}\n`);
        break;

      case "step/start":
        newline();
        process.stdout.write(`  ${tag}${blue(`▸ step ${data.step}`)}\n`);
        break;

      case "subagent/start":
        subagentsActive++;
        newline();
        process.stdout.write(
          `      ${magenta("⤷ 委派")} ${bold(String(data.name))} ` +
            `${dim(`(${data.fork ? "fork" : "spawn"} · ${data.preset ?? "general"} · ${data.thoroughness ?? "medium"} · depth ${data.depth} · 活跃 ${data.active})`)} ` +
            `${dim(String(data.description ?? ""))}\n`,
        );
        break;

      case "subagent/settled":
        subagentsActive = Math.max(0, subagentsActive - 1);
        newline();
        process.stdout.write(
          `      ${green("⟵ 子代理完成")} ${bold(String(data.name))} ` +
            `${dim(`(${data.preset ?? "general"}) status=${data.status} · ${data.outputChars} 字符 · 其余活跃 ${data.active}`)}\n`,
        );
        break;

      case "user/message":
        process.stdout.write(
          `      ${data.source ? yellow(`(${data.source}) `) : ""}${dim("user: ")}${dim(String(data.text).slice(0, 60))}\n`,
        );
        break;

      case "llm/request":
        process.stdout.write(
          `      ${tag}${dim("→ 请求")} ${bold("msgs=" + data.messages)} ` +
            `${dim(`≈${data.estimatedTokens ?? "?"}tok · 日志 ${data.logLength} / surface ${data.nodeCount}`)}\n`,
        );
        break;

      case "meter": {
        // 只在压力过半时提示，避免每步刷屏
        const pressure = Number(data.pressure ?? 0);
        if (pressure < 0.5) break;
        process.stdout.write(
          `      ${tag}${yellow("◐ ctx")} ${bold(String(data.lastInput))}/${data.budget} tok ` +
            `${dim(
              `(${(pressure * 100).toFixed(0)}% · 学习系数 CJK ${Number(data.wCjk).toFixed(2)} / 其余 ${Number(
                data.wOther,
              ).toFixed(3)} · ${data.samples} 样本)`,
            )}\n`,
        );
        break;
      }

      case "assistant/delta":
        // 子代理不流式；有子代理活跃时根 agent 也缓冲整条打印，避免输出被打断成两截
        if (!opts.stream || data.agent || subagentsActive > 0) break;
        if (!streaming) {
          process.stdout.write("      " + bold("● "));
          streaming = true;
        }
        process.stdout.write(String(data.text));
        break;

      case "assistant/message": {
        newline();
        const usage = data.usage as { input: number; output: number };
        const calls = data.toolCalls as string[];
        const text = String(data.text ?? "").trim();
        // 子代理的正文在这里整条打印（可能多行）
        if (data.agent && text) {
          for (const line of text.split("\n")) process.stdout.write(`      ${tag}${dim(line)}\n`);
        }
        process.stdout.write(
          `      ${tag}${dim("← 回复")} ${text && !data.agent ? dim(`"${text.slice(0, 46)}${text.length > 46 ? "…" : ""}"`) : dim(`(${text.length} 字符)`)} ` +
            `${calls.length > 0 ? magenta("tools=" + calls.join(",")) : dim("tools=[]")} ` +
            `${dim(`↑${usage?.input ?? 0} ↓${usage?.output ?? 0}`)}\n`,
        );
        break;
      }

      case "tool/dispatch": {
        batchTotals.set(key(data), Number(data.total ?? 0));
        if (Number(data.total) > 1) {
          process.stdout.write(
            `      ${tag}${cyan("⇉ 派发")} ${bold(String(data.total))} 个调用 ` +
              `${dim(`(可并发 ${data.parallel} · 独占 ${data.exclusive} · 上限 ${data.limit})`)}\n`,
          );
        }
        break;
      }

      case "tool/finish":
        if ((batchTotals.get(key(data)) ?? 0) > 1) {
          process.stdout.write(
            `        ${tag}${dim(`↳ 完成 #${data.doneOrder}  ${data.name}  ${data.ms}ms`)}\n`,
          );
        }
        break;

      case "tool/call":
        process.stdout.write(
          `      ${tag}${magenta("⚙ tool")} ${bold(String(data.name))} ${dim(JSON.stringify(data.input).slice(0, 90))}\n`,
        );
        break;

      case "plan/change": {
        newline();
        process.stdout.write(dim(`  📝 ${data.active ? "已进入计划模式（只读调研）" : "已退出计划模式"}\n`));
        break;
      }

      case "plan/approved": {
        newline();
        process.stdout.write(dim(`  📝 计划已批准（${data.chars ?? "?"} 字符），开始执行\n`));
        break;
      }

      case "plan/rejected": {
        newline();
        process.stdout.write(dim(`  📝 计划未通过${data.feedback ? `：${String(data.feedback)}` : ""}，继续规划\n`));
        break;
      }

      case "goal/change": {
        const goal = data.goal as { objective?: string; phase?: string; roundsStarted?: number; maxGoalRounds?: number } | null;
        newline();
        if (goal) {
          process.stdout.write(
            dim(
              `  🎯 目标：${goal.objective} · ${goal.phase}（轮次 ${goal.roundsStarted}/${goal.maxGoalRounds} · ${String(data.activation ?? "")}）\n`,
            ),
          );
        } else {
          process.stdout.write(dim("  🎯 目标已清空\n"));
        }
        break;
      }

      case "goal/round": {
        newline();
        process.stdout.write(dim(`  🎯 goal 自动续行：第 ${data.round}/${data.max} 轮\n`));
        break;
      }

      case "goal/blocked": {
        newline();
        process.stdout.write(dim(`  🎯 goal 受阻（${String(data.reason ?? "")}）\n`));
        break;
      }

      case "todo/write": {
        // emit 的签名是 (type, data)：这里必须用 data，不是事件对象。
        const todos = (data.todos as Array<{ content: string; status: string }> | undefined) ?? [];
        const label: Record<string, string> = { pending: "待办", in_progress: "进行中", completed: "已完成" };
        const lines = todos.map(
          (todo, index) => `    ${index + 1}. [${label[todo.status] ?? todo.status}] ${todo.content}`,
        );
        newline();
        process.stdout.write(dim(`  📋 任务清单（${todos.length} 项）\n${lines.join("\n")}\n`));
        break;
      }

      case "tool/result": {
        const content = String(data.content ?? "");
        const first = content.split("\n")[0].slice(0, 80);
        const mark = data.isError ? red("✗") : green("✓");
        process.stdout.write(`      ${tag}${mark} ${dim(String(data.name ?? ""))} ${dim(first)}\n`);
        if (opts.toolOutput) {
          for (const line of content.split("\n").slice(1, 3)) {
            process.stdout.write(`        ${tag}${dim(line.slice(0, 90))}\n`);
          }
        }
        break;
      }

      case "approval/required":
        newline();
        process.stdout.write(`      ${tag}${yellow(`? 需要确认 ${data.name} [${data.risk}]`)} ${dim(String(data.reason ?? ""))}\n`);
        break;

      case "approval/resolved":
        process.stdout.write(`        ${tag}${data.approved ? green("已批准") : red("已拒绝")}\n`);
        break;

      // 提问（ask_user）：问题正文由通道自己打印（终端里要带序号、要和输入提示挨着），
      // 这里只留一行"发生过一次提问"的事实，避免同一句话在终端出现两遍。
      case "ask/required": {
        const n = Array.isArray(data.questions) ? data.questions.length : 1;
        newline();
        process.stdout.write(
          `      ${tag}${cyan(`? 停下来问用户（${String(data.channel ?? "?")} · ${n} 道题）`)}\n`,
        );
        break;
      }

      case "ask/answered": {
        const n = Number(data.answers ?? 0);
        process.stdout.write(`        ${tag}${dim(`← 收到回答（${n} 道题${data.late ? " · 迟到" : ""}）`)}\n`);
        break;
      }

      // 熔断（课件第 4 层）：只在"状态变了"或"真的拒了一次请求"时说话，不逐条刷屏
      case "breaker/open":
        newline();
        process.stdout.write(
          `      ${tag}${yellow(`⚡ 熔断打开：${String(data.name)} 连续 ${String(data.failures)} 次失败`)}` +
            ` ${dim(`（${Math.ceil(Number(data.cooldownMs) / 1000)}s 内不再请求${data.code ? ` · ${String(data.code)}` : ""}${data.server ? ` · ${String(data.server)}` : ""}）`)}\n`,
        );
        break;

      case "breaker/rejected":
        newline();
        process.stdout.write(
          `      ${tag}${yellow(`⚡ 熔断中，跳过请求`)} ${dim(`剩余 ${Math.ceil(Number(data.remainingMs) / 1000)}s`)}\n`,
        );
        break;

      case "breaker/closed":
        process.stdout.write(
          `        ${tag}${dim(`⚡ 熔断恢复（${String(data.name)}）`)}\n`,
        );
        break;

      case "web/search": {
        newline();
        const qs = Array.isArray(data.queries) ? data.queries.join(" / ") : "";
        process.stdout.write(
          `      ${tag}${cyan("⌕ 联网搜索")} ${dim(`「${qs.slice(0, 60)}」`)} ` +
            `${bold(String(data.sources))} 条来源 ${dim(`(${data.searches} 次服务端搜索 · ${data.ms}ms · 丢弃服务端正文 ${data.discardedText} 字符)`)}\n`,
        );
        break;
      }

      case "web/fetch": {
        newline();
        process.stdout.write(
          `      ${tag}${cyan("⇣ 打开网页")} ${dim(String(data.url).slice(0, 80))} ` +
            `${dim(`(${data.chars} 字符${data.cached ? " · 缓存" : ` · ${data.ms}ms`}${data.truncated ? " · 已截断" : ""})`)}\n`,
        );
        break;
      }

      case "web/search-failed":
      case "web/fetch-failed":
        process.stdout.write(
          `      ${tag}${red("✗ 联网失败")} ${dim(`${String(data.code)} · ${String(data.ms)}ms · ${String(data.url ?? (Array.isArray(data.queries) ? data.queries.join(" ") : ""))}`)}\n`,
        );
        break;

      case "ask/pending":
        process.stdout.write(
          `      ${tag}${yellow("◷ 前台窗口到点")} ${dim("问题仍可回答（用户之后作答会成为一条 user 消息）")}\n`,
        );
        break;

      case "ask/unavailable":
        process.stdout.write(`      ${tag}${yellow("⊘ 没有拿到回答")} ${dim(String(data.reason ?? ""))}\n`);
        break;

      case "compaction":
        newline();
        process.stdout.write(
          `      ${tag}${yellow("⟲ 压缩")} 遮蔽 ${data.shadowed} 个节点 ` +
            `${dim(`≈${data.tokensBefore} → ≈${data.tokensAfter} tok · 日志 ${data.logLength} / surface ${data.nodeCount}`)}\n`,
        );
        break;

      case "anchor/hint":
        process.stdout.write(`      ${tag}${yellow("⚑ 检测到可能的长期约束，已提示模型考虑固化")}\n`);
        break;

      case "anchor/flushed":
        process.stdout.write(`      ${tag}${green(`🔒 已固化 ${data.count} 条锚点（此后压缩不会丢弃）`)}\n`);
        break;

      case "repeat/reminder":
        process.stdout.write(
          `      ${tag}${yellow(
            `⟳ 循环保护：${String(data.tool)} 连续 ${String(data.count)} 次相同调用` +
              `${data.kind === "gentle" ? "（温和提醒）" : "（详细提醒）"}`,
          )}\n`,
        );
        break;

      case "system/prompt":
        process.stdout.write(
          `      ${tag}${dim(
            `🧩 系统提示词装配（${String(data.sections?.length ?? 0)} 段 · ${String(data.chars)} 字符 · ${String(data.hash)}）` +
              `${data.first ? "" : "（已更新）"}`,
          )}\n`,
        );
        break;

      case "runtime/context":
        process.stdout.write(
          `      ${tag}${dim(`🕒 运行时上下文注入（${String(data.time ?? "")} · 策略 ${String(data.policy ?? "?")} · ${String(data.chars)} 字符，不占 surface）`)}\n`,
        );
        break;

      case "llm/retry": {
        const discarded = Number(data.discardedChars ?? 0);
        const failure = (data.failure ?? {}) as { code?: string; status?: number };
        process.stdout.write(
          `      ${tag}${yellow(
            `↻ 请求失败（${String(failure.code ?? "UNKNOWN")}${failure.status ? ` / HTTP ${String(failure.status)}` : ""}），` +
              `${String(data.delayMs)}ms 后重试（第 ${String(data.retry)}/${String(data.maxRetries)} 次）`,
          )}${discarded > 0 ? dim(` · 上一次已吐出的 ${discarded} 字符作废`) : ""}\n`,
        );
        break;
      }

      case "llm/retry-give-up": {
        const reason = String(data.reason);
        const why =
          reason === "retry-after-too-long"
            ? `服务端要求等 ${String(data.providerDelayMs)}ms，超过上限 —— 直接失败，不撞墙也不干等`
            : reason === "exhausted"
              ? "重试预算用尽"
              : "这类失败重试没有意义";
        process.stdout.write(`      ${tag}${red(`✗ 放弃重试（${String(data.code)}）：${why}`)}\n`);
        break;
      }

      case "prune":
        newline();
        process.stdout.write(
          `      ${tag}${yellow("✂ 剪枝")} ${bold(String(data.pruned))} 条工具结果 ` +
            `${dim(`${data.charsBefore} → ${data.charsAfter} 码点（不花模型钱）`)}\n`,
        );
        break;

      case "workflow/plan": {
        newline();
        const phases = (data.phases as string[]) ?? [];
        process.stdout.write(`      ${yellow("▤ workflow 计划")}\n`);
        process.stdout.write(`        阶段：${phases.join(" → ")}\n`);
        process.stdout.write(
          `        预计：${bold(String(data.expectedAgents))} 个子代理 · ${dim(`≈${data.estimateTokens} tokens`)}\n`,
        );
        process.stdout.write(`        理由：${dim(String(data.reason ?? ""))}\n`);
        break;
      }

      case "workflow/phase":
        newline();
        process.stdout.write(`      ${cyan("◆ 阶段")} ${bold(String(data.name))}\n`);
        break;

      case "workflow/agent":
        if (data.state === "start") {
          process.stdout.write(`        ${dim(`· #${data.index} ${data.label} [${data.phase}]`)}\n`);
        } else {
          const outcome = String(data.outcome ?? (data.ok ? "completed" : "failed"));
          const mark = outcome === "completed" ? green("✓") : outcome === "cancelled" ? yellow("⊘") : red("✗");
          process.stdout.write(`        ${mark} ${dim(`#${data.index} ${data.label} ${outcome} ${data.chars} 字符`)}\n`);
        }
        break;

      case "workflow/log":
        process.stdout.write(`        ${dim("| " + data.message)}\n`);
        break;

      case "workflow/end":
        newline();
        process.stdout.write(
          `      ${data.ok ? green("▤ workflow 完成") : red("▤ workflow 失败")} ` +
            `${dim(
              `${data.agents} 个子代理 · 失败 ${data.failed} · ${data.ms}ms · 实际 ≈${data.tokens} tokens（预估 ≈${data.estimateTokens}）`,
            )}\n`,
        );
        break;

      case "workflow/cancelled":
        process.stdout.write(`      ${yellow("▤ workflow 已取消")} ${dim(String(data.reason ?? ""))}\n`);
        break;

      case "notice": {
        const level = String(data.level ?? "info");
        if (level === "info" && !opts.thinking) break;
        newline();
        const color = level === "error" ? red : level === "warn" ? yellow : dim;
        process.stdout.write(`      ${tag}${color("· " + data.message)}\n`);
        break;
      }

      case "turn/end": {
        newline();
        const reason = data.reason as { kind: string; message?: string };
        const color = reason.kind === "error" ? red : reason.kind === "max-tokens" ? yellow : green;
        if (reason.kind !== "completed") {
          process.stdout.write(`  ${tag}${color(`turn/end: ${reason.kind}`)} ${reason.message ? dim(reason.message) : ""}\n`);
        }
        break;
      }

      default:
        break;
    }
  };

  return { emit };
}
