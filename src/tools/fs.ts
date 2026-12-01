/** 文件系统工具。所有输出都带明确边界或行号，方便模型下一步直接引用。 */

import type { ImageMeta } from "../domain/index.ts";
import {
  WIDER_MODES,
  checkWrite,
  escalationHintMarker,
  sandboxDenialMarker,
  sandboxFailure,
  validateEscalationArgs,
} from "../core/sandbox.ts";

/** 图片扩展名（和官方 Read 工具一致）。 */
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/**
 * 附件存储由装配层注入（fs 工具是模块级单例，拿不到 agent 的配置）。
 * 没注入 = 这个部署不支持图片，read_file 遇到图片会明确报错，而不是按二进制拒绝。
 */
let attachmentStore: { save(bytes: Buffer, options?: { source?: string }): ImageMeta; maxBytes?: number } | undefined;
export function setAttachmentStore(store: typeof attachmentStore): void {
  attachmentStore = store;
}

import fs from "node:fs";
import path from "node:path";
import type { Tool, ToolContext, ToolOutcome } from "../domain/index.ts";

const MAX_READ_BYTES = 400_000;
const MAX_LINES = 2000;
const MAX_LIST = 300;
const MAX_GREP = 80;

const IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".venv", "venv",
  "__pycache__", ".idea", ".vscode", ".turbo", "coverage",
]);

function resolveIn(cwd: string, p: string | undefined): string {
  if (!p || p.trim() === "") return cwd;
  return path.resolve(cwd, p);
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 2048);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}

export const readFileTool: Tool = {
  name: "read_file",
  description: "读取一个文本文件，返回带行号的内容。大文件用 offset/limit 分段读。二进制文件会被拒绝。",
  risk: "read",
  // 只读工具可以并发：它们不改任何状态，彼此没有顺序依赖
  isConcurrencySafe: () => true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "文件路径，相对路径基于工作目录" },
      offset: { type: "integer", description: "起始行号（1 开始），默认 1" },
      limit: { type: "integer", description: "最多读取多少行，默认 2000" },
    },
    required: ["path"],
  },
  async run(input, ctx: ToolContext): Promise<ToolOutcome> {
    const abs = resolveIn(ctx.cwd, input.path as string);
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return { content: `错误：文件不存在 —— ${abs}`, isError: true };
    }
    if (st.isDirectory()) return { content: `错误：${abs} 是目录，请用 list_dir。`, isError: true };

    // 图片：不按文本读，交给附件存储 → 作为**图像内容**发给模型（Claude Read 同款行为：
    // 文本里给一行元数据，图本身走 image 块）。这样模型能"看见"截图/示意图。
    if (IMAGE_EXTENSIONS.has(path.extname(abs).toLowerCase())) {
      if (!attachmentStore) {
        return { content: "错误：这个部署没有启用图片附件（attachmentStore 未配置）。", isError: true };
      }
      if (st.size > (attachmentStore.maxBytes ?? 4 * 1024 * 1024)) {
        return {
          content: `错误：图片过大（${fmtSize(st.size)}）。我们不做缩放 —— 请先缩小图片再读。`,
          isError: true,
        };
      }
      try {
        const meta = attachmentStore.save(fs.readFileSync(abs), { source: path.relative(ctx.cwd, abs).split(path.sep).join("/") });
        return {
          content:
            `[图片：${meta.mediaType} ${meta.width}×${meta.height}，${fmtSize(meta.bytes)}，${abs}]\n` +
            "（图片内容作为图像附在本条工具结果里；坐标按 1:1 对应，缩放为 1.00）",
          images: [meta],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: `错误：读图片失败 —— ${message}`, isError: true };
      }
    }
    if (st.size > MAX_READ_BYTES) {
      return { content: `错误：文件过大（${fmtSize(st.size)}），请用 offset/limit 分段读，或用 grep 定位。`, isError: true };
    }
    const buf = fs.readFileSync(abs);
    if (looksBinary(buf)) return { content: `错误：${abs} 看起来是二进制文件。`, isError: true };

    const lines = buf.toString("utf8").split(/\r?\n/);
    const offset = Math.max(1, Number(input.offset ?? 1));
    const limit = Math.min(Math.max(1, Number(input.limit ?? MAX_LINES)), MAX_LINES);
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const numbered = slice.map((l, i) => `${String(offset + i).padStart(6)}│ ${l}`).join("\n");
    const more = offset - 1 + limit < lines.length;
    return {
      content:
        `# ${abs}（共 ${lines.length} 行，显示 ${offset}-${Math.min(offset - 1 + limit, lines.length)}）\n` +
        numbered +
        (more ? `\n…下一段用 offset=${offset + limit}` : ""),
    };
  },
};

export const writeFileTool: Tool = {
  name: "write_file",
  description: "创建或整体覆盖一个文件，自动创建父目录。覆盖已有文件前应先用 read_file 看过。",
  risk: "write",
  sandboxAware: true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "文件路径" },
      content: { type: "string", description: "完整文件内容" },
      sandbox_permissions: { type: "string", enum: ["workspace-write", "danger-full-access"], description: "仅当沙箱拒绝、且需要更宽权限时填；必须与 justification 成对" },
      justification: { type: "string", description: "为什么需要升权（一句话）" },
    },
    required: ["path", "content"],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const abs = resolveIn(ctx.cwd, input.path as string);
    const gate = await sandboxWriteGate(abs, input as Record<string, unknown>, ctx);
    if (gate) return gate;
    const content = String(input.content ?? "");
    const existed = fs.existsSync(abs);
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    } catch (err) {
      return { content: `错误：写入 ${abs} 失败 —— ${(err as Error).message}`, isError: true };
    }
    return {
      content: `${existed ? "已覆盖" : "已创建"} ${abs}（${content.length} 字符，${content.split(/\r?\n/).length} 行）`,
    };
  },
};

export const editFileTool: Tool = {
  name: "edit_file",
  description: "把文件里的一段文本替换成另一段。old_string 必须在文件中唯一出现，否则报错并告知出现次数。",
  risk: "write",
  sandboxAware: true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      old_string: { type: "string", description: "要被替换的原文，需唯一" },
      new_string: { type: "string", description: "替换后的内容" },
      replace_all: { type: "boolean", description: "是否替换全部出现，默认 false" },
      sandbox_permissions: { type: "string", enum: ["workspace-write", "danger-full-access"], description: "仅当沙箱拒绝时填；必须与 justification 成对" },
      justification: { type: "string", description: "为什么需要升权（一句话）" },
    },
    required: ["path", "old_string", "new_string"],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const abs = resolveIn(ctx.cwd, input.path as string);
    if (!fs.existsSync(abs)) return { content: `错误：文件不存在 —— ${abs}`, isError: true };
    const gate = await sandboxWriteGate(abs, input as Record<string, unknown>, ctx);
    if (gate) return gate;
    if (fs.statSync(abs).isDirectory()) return { content: `错误：${abs} 是目录。`, isError: true };

    const original = fs.readFileSync(abs, "utf8");
    const oldS = String(input.old_string ?? "");
    const newS = String(input.new_string ?? "");
    if (oldS === "") return { content: "错误：old_string 不能为空。", isError: true };

    const count = original.split(oldS).length - 1;
    if (count === 0) {
      return { content: `错误：在 ${abs} 中找不到该 old_string。请先用 read_file 确认原文（注意缩进和换行）。`, isError: true };
    }
    if (count > 1 && input.replace_all !== true) {
      return { content: `错误：old_string 出现了 ${count} 次，不唯一。请扩大上下文使其唯一，或传 replace_all=true。`, isError: true };
    }
    const updated = input.replace_all === true ? original.split(oldS).join(newS) : original.replace(oldS, newS);
    try {
      fs.writeFileSync(abs, updated, "utf8");
    } catch (err) {
      return { content: `错误：写入失败 —— ${(err as Error).message}`, isError: true };
    }
    return { content: `已修改 ${abs}（替换 ${input.replace_all === true ? count : 1} 处）` };
  },
};


/** 沙箱写边界：返回 undefined = 允许；否则返回拒绝结果（带 marker/hint/升权）。 */
async function sandboxWriteGate(
  abs: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome | undefined> {
  if (!ctx.sandbox) return undefined;
  const policy = {
    mode: ctx.sandbox.mode,
    workspaceRoot: ctx.sandbox.workspaceRoot,
    additionalWritableRoots: ctx.sandbox.additionalWritableRoots,
    shellSandbox: ctx.sandbox.shellSandbox,
  };
  const denied = checkWrite(policy, abs);
  if (!denied) return undefined;
  const perms = input.sandbox_permissions;
  const justification = input.justification;
  try {
    validateEscalationArgs(perms, justification);
  } catch (err) {
    return { content: sandboxFailure(err, "write", policy.mode), isError: true };
  }
  if (perms === undefined) {
    return {
      content: `${sandboxDenialMarker(policy.mode)} ${denied}\n${escalationHintMarker("write")}`,
      isError: true,
    };
  }
  const target = String(perms) as import("../core/sandbox.ts").SandboxMode;
  if (!WIDER_MODES[policy.mode].includes(target)) {
    return { content: `${sandboxDenialMarker(policy.mode)} 升权目标必须比当前模式严格更宽`, isError: true };
  }
  const approved = await ctx.sandbox.requestEscalation(target, String(justification));
  if (!approved) {
    return { content: `${sandboxDenialMarker(policy.mode)} 升权被拒绝；文件未写入。`, isError: true };
  }
  const stillDenied = checkWrite({ ...policy, mode: target }, abs);
  if (stillDenied) {
    return { content: `${sandboxDenialMarker(target)} 即使升权到 ${target} 也不允许写这里：${stillDenied}`, isError: true };
  }
  return undefined;
}

export const listDirTool: Tool = {
  name: "list_dir",
  description: "列出目录内容，带大小。recursive=true 时递归，自动跳过 node_modules/.git 等。",
  risk: "read",
  // 只读工具可以并发：它们不改任何状态，彼此没有顺序依赖
  isConcurrencySafe: () => true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "目录路径，默认工作目录" },
      recursive: { type: "boolean", description: "是否递归，默认 false" },
    },
    required: [],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const abs = resolveIn(ctx.cwd, input.path as string | undefined);
    if (!fs.existsSync(abs)) return { content: `错误：目录不存在 —— ${abs}`, isError: true };
    if (!fs.statSync(abs).isDirectory()) return { content: `错误：${abs} 不是目录。`, isError: true };

    const recursive = input.recursive === true;
    const lines: string[] = [];
    let hits = 0;

    const walk = (dir: string, prefix: string) => {
      if (hits >= MAX_LIST) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const e of entries) {
        if (hits >= MAX_LIST) return;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (IGNORE_DIRS.has(e.name)) {
            lines.push(`${prefix}${e.name}/  (已跳过)`);
            hits++;
            continue;
          }
          lines.push(`${prefix}${e.name}/`);
          hits++;
          if (recursive) walk(full, prefix + "  ");
        } else {
          let size = 0;
          try {
            size = fs.statSync(full).size;
          } catch {
            /* ignore */
          }
          lines.push(`${prefix}${e.name}  ${fmtSize(size)}`);
          hits++;
        }
      }
    };
    walk(abs, "");
    return {
      content: `# ${abs}\n${lines.join("\n")}${hits >= MAX_LIST ? `\n…已达上限 ${MAX_LIST} 条，请缩小范围` : ""}`,
    };
  },
};

export const grepTool: Tool = {
  name: "grep",
  description: "按正则搜索文件内容，返回 文件:行号: 内容。用于在大项目里定位，比逐个读文件快得多。",
  risk: "read",
  // 只读工具可以并发：它们不改任何状态，彼此没有顺序依赖
  isConcurrencySafe: () => true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      pattern: { type: "string", description: "正则表达式" },
      path: { type: "string", description: "搜索根目录，默认工作目录" },
      include: { type: "string", description: "文件名 glob，如 *.ts 或 *.{js,jsx}" },
    },
    required: ["pattern"],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const root = resolveIn(ctx.cwd, input.path as string | undefined);
    if (!fs.existsSync(root)) return { content: `错误：路径不存在 —— ${root}`, isError: true };

    let re: RegExp;
    try {
      re = new RegExp(String(input.pattern), "m");
    } catch (err) {
      return { content: `错误：正则非法 —— ${(err as Error).message}`, isError: true };
    }
    const includeRe = input.include ? globToRegExp(String(input.include)) : undefined;
    const out: string[] = [];
    let scanned = 0;

    const walk = (dir: string) => {
      if (out.length >= MAX_GREP) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= MAX_GREP) return;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!IGNORE_DIRS.has(e.name)) walk(full);
          continue;
        }
        if (!e.isFile()) continue;
        if (includeRe && !includeRe.test(e.name)) continue;
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        if (size > 1_500_000) continue;
        scanned++;
        let text: string;
        try {
          text = fs.readFileSync(full, "utf8");
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && out.length < MAX_GREP; i++) {
          if (re.test(lines[i])) {
            out.push(`${path.relative(ctx.cwd, full)}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
          }
        }
      }
    };
    walk(root);

    if (out.length === 0) return { content: `未匹配到 "${input.pattern}"（扫描 ${scanned} 个文件）` };
    return { content: out.join("\n") + (out.length >= MAX_GREP ? `\n…已达上限 ${MAX_GREP} 条` : "") };
  },
};

function globToRegExp(glob: string): RegExp {
  let body = "";
  for (const ch of glob) {
    if (ch === "*") body += "[^/]*";
    else if (ch === "?") body += "[^/]";
    else if (ch === "{") body += "(";
    else if (ch === "}") body += ")";
    else if (ch === ",") body += "|";
    else body += ch.replace(/[.+^$[\]\\()]/g, "\\$&");
  }
  return new RegExp(`^${body}$`);
}
