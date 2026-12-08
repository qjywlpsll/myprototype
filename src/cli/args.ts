/** CLI 参数解析与终端样式。只属于 cli 层，核心不依赖它。 */

import { stdout } from "node:process";

export interface Args {
  prompt?: string;
  resume?: string;
  list: boolean;
  /** --all：与 --list 搭配，连子代理会话一起列出（默认只列顶层会话） */
  all: boolean;
  policy?: string;
  model?: string;
  cwd?: string;
  yes: boolean;
  quiet: boolean;
  noShell: boolean;
  noAsk: boolean;
  /** --image <path>：附加图片（可重复） */
  images?: string[];
  /** --plan：以计划模式开始（只读调研，提交计划待批） */
  plan?: boolean;
  /** --sandbox <mode>：覆盖沙箱模式（read-only / workspace-write / danger-full-access） */
  sandbox?: string;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { list: false, all: false, yes: false, quiet: false, noShell: false, noAsk: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "-p" || v === "--prompt") a.prompt = argv[++i];
    else if (v === "--resume") a.resume = argv[++i];
    else if (v === "--list") a.list = true;
    else if (v === "--all") a.all = true;
    else if (v === "--policy") a.policy = argv[++i];
    else if (v === "-m" || v === "--model") a.model = argv[++i];
    else if (v === "--cwd") a.cwd = argv[++i];
    else if (v === "-y" || v === "--yes") a.yes = true;
    else if (v === "-q" || v === "--quiet") a.quiet = true;
    else if (v === "--no-shell") a.noShell = true;
    else if (v === "--no-ask") a.noAsk = true;
    else if (v === "--plan") a.plan = true;
    else if (v === "--sandbox") a.sandbox = argv[++i];
    else if (v === "--image") (a.images ??= []).push(argv[++i] ?? "");
    else if (v === "-h" || v === "--help") {
      printHelp();
      process.exit(0);
    } else if (!v.startsWith("-") && a.prompt === undefined) a.prompt = v;
  }
  return a;
}

export function printHelp(): void {
  stdout.write(`myprototype — 一个可用的 agent harness

用法: node src/main.ts [选项] [prompt]

  -p, --prompt <text>    一次性执行
      --resume <id>      继续已有会话
      --list             列出所有会话（默认只列顶层会话）
      --all              与 --list 搭配：连子代理会话一起列出
      --policy <name>    readonly | ask | allow | trust（默认 ask）
                         trust = 完全信任：不审批、无路径围栏、本机全盘读写删改
  -m, --model <name>     覆盖模型
      --cwd <dir>        工作目录
  -y, --yes              自动批准所有审批
  -q, --quiet            不打印工具输出
      --no-shell         不注册 run_shell
      --no-ask           不注册 ask_user（不给模型反问用户的能力）
      --image <path>     附加图片（可重复；png/jpg/gif/webp）
      --plan             以计划模式开始（只读调研；提交计划待批准）
      --sandbox <mode>   沙箱：read-only | workspace-write | danger-full-access

REPL: /help /tools /prompt /stats /surface /anchors /agents /staff /tasks /triggers
      /sessions /chapter /archive /policy /model /sandbox /plan /exit
`);
}

// ─────────────────────── 终端样式 ───────────────────────

const isTTY = process.stdout.isTTY && !process.env.NO_COLOR;

export function paint(code: string, s: string): string {
  return isTTY ? `\x1b[${code}m${s}\x1b[0m` : s;
}

export const dim = (s: string) => paint("2", s);
export const bold = (s: string) => paint("1", s);
export const red = (s: string) => paint("31", s);
export const green = (s: string) => paint("32", s);
export const yellow = (s: string) => paint("33", s);
export const cyan = (s: string) => paint("36", s);
