/**
 * 命令退出码的**语义**（1.4 补充，抄 Claude Code 的 `commandSemantics`）。
 *
 * ============================================================================
 * 为什么需要它
 * ============================================================================
 *
 * 我们的 shell 工具原来只看"退出码 ≠ 0 = 失败"。但很多命令用退出码表达**信息**而不是错误：
 *
 *   grep 没匹配 → 1        （不是失败，是"没有"）
 *   rg 没匹配   → 1
 *   diff 有差异 → 1        （差异是结果，不是错误）
 *   test 条件假 → 1
 *   git grep 没匹配 → 1
 *
 * 把它们标成 `isError` 的代价很具体：模型会去"修"一个没坏的东西（换命令、加参数、
 * 甚至改写代码）。这正是 0.1 那条判据的反面 —— **理由必须正确**：
 * 工具结果说什么，模型下一步就会照做什么。
 *
 * ============================================================================
 * 二、怎么判定
 * ============================================================================
 *
 * 只做**第一段命令**的判定（`FOO=1 grep x | head` 也要认出来）。规则表很小，
 * 只覆盖真实会遇到的几条；认不出来就按"非零即失败"处理（保守默认）。
 * 命中语义时**不是**把退出码抹掉，而是：`isError: false` + 一句说明，
 * 退出码照样留在结果的头部（事实不丢，解释更准）。
 */

/** 一条命令的退出码解释。 */
export interface ExitVerdict {
  /** 这个退出码算不算"失败" */
  isError: boolean;
  /** 给模型看的一句解释（有就追加到结果里） */
  note?: string;
}

/** 环境变量前缀 / 包装命令：要剥掉才能看到真正的命令名。 */
const WRAPPERS = new Set(["sudo", "command", "env", "time", "nohup", "exec"]);

/** 取"第一段命令"的命令名与参数（跳过 `FOO=bar` 与包装命令）。 */
export function firstCommand(command: string): { name: string; args: string[] } {
  const tokens = tokenizeFirstSegment(command);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index++;
      continue;
    }
    if (WRAPPERS.has(token)) {
      index++;
      continue;
    }
    return { name: token, args: tokens.slice(index + 1) };
  }
  return { name: "", args: [] };
}

/** 只切第一段命令（遇到 `|`、`;`、`&&`、`||` 停）—— 后面管道的退出码归谁很复杂，不猜。 */
function tokenizeFirstSegment(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if ("|;&\n".includes(ch)) break;
    if (/\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

/**
 * 解释退出码。只对"退出码有特殊含义"的命令做说明，其余沿用非零即失败。
 */
export function interpretExit(command: string, exitCode: number): ExitVerdict {
  if (exitCode === 0) return { isError: false };
  const { name, args } = firstCommand(command);
  const base = name.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();

  // grep 家族：0 有匹配 / 1 没匹配 / 2+ 出错
  if (["grep", "egrep", "fgrep", "rg", "ag", "ack", "ack-grep", "select-string", "findstr", "sls"].includes(base)) {
    if (exitCode === 1) return { isError: false, note: `${base} 退出码 1 = 没有匹配（不是失败）` };
    return { isError: true };
  }

  // diff / cmp 家族：1 = 有差异（是结果，不是错误）
  if (["diff", "diff3", "cmp", "colordiff", "icdiff"].includes(base)) {
    if (exitCode === 1) return { isError: false, note: `${base} 退出码 1 = 内容有差异（不是失败）` };
    return { isError: true };
  }

  // test / [ / [[ ：1 = 条件不成立
  if (base === "test" || base === "[" || base === "[[") {
    return { isError: false, note: "条件不成立（退出码 1 不是失败）" };
  }

  // git 子命令：grep 没匹配 / diff --exit-code 有差异
  if (base === "git") {
    const sub = (args[0] ?? "").toLowerCase();
    if (sub === "grep" && exitCode === 1) return { isError: false, note: "git grep 退出码 1 = 没有匹配（不是失败）" };
    if (sub === "diff" && exitCode === 1 && args.some((a) => a.includes("--exit-code"))) {
      return { isError: false, note: "git diff --exit-code 退出码 1 = 有差异（不是失败）" };
    }
    return { isError: true };
  }

  // find：GNU find 用 1 表示"遇到错误"，所以仍然算失败
  return { isError: true };
}
