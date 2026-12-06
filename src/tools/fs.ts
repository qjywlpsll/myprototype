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
 *
 * `dir` 只用于沙箱写边界检查：把图片落盘**是一次写**，不能因为它在 read_file 里
 * 就绕过 read-only / workspace-write。
 */
let attachmentStore: { save(bytes: Buffer, options?: { source?: string }): ImageMeta; maxBytes?: number; dir?: string } | undefined;
export function setAttachmentStore(store: typeof attachmentStore): void {
  attachmentStore = store;
}

import fs from "node:fs";
import path from "node:path";
import type { Tool, ToolContext, ToolOutcome } from "../domain/index.ts";

const MAX_READ_BYTES = 400_000;
const MAX_LINES = 2000;
const MAX_LIST = 300;
/** grep / glob 的默认输出条数与硬上限（超了要模型自己收窄范围，而不是把输出刷爆） */
const MAX_GREP_DEFAULT = 80;
const MAX_GREP_LIMIT = 400;
const MAX_GLOB_DEFAULT = 100;
const MAX_GLOB_LIMIT = 400;
/** 搜索/遍历时最多看多少个文件（防止在巨型目录里扫到天荒地老） */
const MAX_SCAN_FILES = 50_000;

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
        // read_file 落盘图片 = 一次写。沙箱（read-only / workspace-write）必须覆盖它，
        // 否则"只读工具"会变成写入任意 .png 的通道（附件目录在 sessions/ 下，也可能在工作区外）。
        if (ctx.sandbox && attachmentStore.dir) {
          const denied = checkWrite(
            {
              mode: ctx.sandbox.mode,
              workspaceRoot: ctx.sandbox.workspaceRoot,
              additionalWritableRoots: ctx.sandbox.additionalWritableRoots,
              shellSandbox: ctx.sandbox.shellSandbox,
            },
            path.join(attachmentStore.dir, "_probe.png"),
          );
          if (denied) {
            return {
              content: `${sandboxDenialMarker(ctx.sandbox.mode)} 无法把图片写入附件目录：${denied}\n` +
                `（图片不会按文本读；要么放宽沙箱，要么用 list_dir/grep 定位。）`,
              isError: true,
            };
          }
        }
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
    // 第二参必须是函数：字符串形式的替换会展开 `$&` / `$'` / `$1` 这类模式，
    // 于是"替换成含 $& 的新内容"会静默多插一份原文。
    const updated = input.replace_all === true ? original.split(oldS).join(newS) : original.replace(oldS, () => newS);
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

/**
 * 把 glob 编译成正则。支持 `**` / `*` / `?` / `{a,b}`。
 *
 * 不含 `/` 的模式按**文件名**匹配（写 `*.ts` 时通常就是这个意思）；
 * 含 `/` 的模式按**相对路径**匹配（例如 `src/` 开头的多级模式，配合 `**`）。
 */
function compileGlob(glob: string): { re: RegExp; basenameOnly: boolean } {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const basenameOnly = !normalized.includes("/");
  return { re: new RegExp(`^${globBody(normalized)}$`), basenameOnly };
}

function globBody(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 2;
        if (pattern[i] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        i++;
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      i++;
      out += "[^/]";
      continue;
    }
    if (ch === "{") {
      const end = findClosingBrace(pattern, i);
      if (end === -1) {
        out += "\\{";
        i++;
        continue;
      }
      out += `(?:${splitAlternatives(pattern.slice(i + 1, end)).map(globBody).join("|")})`;
      i = end + 1;
      continue;
    }
    if ("\\^$+.()|[]".includes(ch)) {
      out += `\\${ch}`;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findClosingBrace(pattern: string, open: number): number {
  let depth = 0;
  for (let i = open; i < pattern.length; i++) {
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitAlternatives(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}

/** 读文件用于搜索；明显二进制/超大/无权限返回 undefined（跳过）。 */
function readSearchableText(file: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size > 1_500_000) return undefined;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return undefined;
  }
  const n = Math.min(buf.length, 2048);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return undefined;
  return buf.toString("utf8");
}

/** 递归遍历文件（跳过 node_modules/.git 等），返回实际遍历到的文件数。 */
function walkFiles(root: string, visit: (full: string) => void): number {
  let visited = 0;
  const walk = (dir: string): void => {
    if (visited >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_SCAN_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      visited++;
      visit(full);
    }
  };
  walk(root);
  return visited;
}

export const grepTool: Tool = {
  name: "grep",
  description:
    "按正则搜索文件内容，返回 文件:行号: 内容；大项目里定位代码的首选。" +
    "支持 ignore_case；output_mode=content|files_with_matches|count；include 做文件名/路径过滤；head_limit 控制输出条数。",
  risk: "read",
  // 只读工具可以并发：它们不改任何状态，彼此没有顺序依赖
  isConcurrencySafe: () => true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      pattern: { type: "string", description: "正则表达式（JS 语法）" },
      path: { type: "string", description: "搜索根目录或单个文件，默认工作目录" },
      include: { type: "string", description: "文件名/路径 glob，如 *.ts、*.{js,jsx}；含 / 时按相对路径匹配" },
      ignore_case: { type: "boolean", description: "忽略大小写，默认 false" },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description: "content=匹配行（默认）/ files_with_matches=只列命中的文件 / count=每个文件的命中行数",
      },
      head_limit: { type: "integer", description: `最多输出多少条（默认 ${MAX_GREP_DEFAULT}，上限 ${MAX_GREP_LIMIT}）` },
    },
    required: ["pattern"],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const rawPattern = String(input.pattern ?? "");
    if (!rawPattern) return { content: "错误：pattern 不能为空。", isError: true };
    const root = resolveIn(ctx.cwd, input.path as string | undefined);
    let rootIsFile = false;
    try {
      rootIsFile = fs.statSync(root).isFile();
    } catch {
      return { content: `错误：路径不存在 —— ${root}`, isError: true };
    }
    let re: RegExp;
    try {
      re = new RegExp(rawPattern, input.ignore_case === true ? "im" : "m");
    } catch (err) {
      return { content: `错误：正则非法 —— ${(err as Error).message}`, isError: true };
    }
    const mode =
      input.output_mode === "files_with_matches" ? "files" : input.output_mode === "count" ? "count" : "content";
    const limit = Math.min(
      MAX_GREP_LIMIT,
      Math.max(1, Number(input.head_limit ?? MAX_GREP_DEFAULT) || MAX_GREP_DEFAULT),
    );
    const includeMatcher = input.include ? compileGlob(String(input.include)) : undefined;
    const includeMatch = (rel: string, name: string): boolean =>
      includeMatcher === undefined ? true : includeMatcher.re.test(includeMatcher.basenameOnly ? name : rel);

    const hits: string[] = [];
    const fileHits: string[] = [];
    const countHits: string[] = [];
    let scannedFiles = 0;
    let matchLines = 0;
    let matchedFiles = 0;
    let stoppedEarly = false;

    const searchFile = (full: string): void => {
      if (mode === "content" && hits.length >= limit) {
        stoppedEarly = true;
        return;
      }
      scannedFiles++;
      const rel = path.relative(ctx.cwd, full).split(path.sep).join("/");
      if (!includeMatch(rel, path.basename(full))) return;
      const text = readSearchableText(full);
      if (text === undefined) return;
      const lines = text.split(/\r?\n/);
      let fileMatches = 0;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        fileMatches++;
        matchLines++;
        if (mode === "content" && hits.length < limit) {
          hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
        }
      }
      if (fileMatches === 0) return;
      matchedFiles++;
      if (mode === "files" && fileHits.length < limit) fileHits.push(rel);
      if (mode === "count" && countHits.length < limit) countHits.push(`${rel}: ${fileMatches}`);
    };

    if (rootIsFile) searchFile(root);
    else walkFiles(root, searchFile);

    if (mode === "content") {
      if (hits.length === 0) return { content: `未匹配到 "${rawPattern}"（扫描 ${scannedFiles} 个文件）` };
      const more = stoppedEarly
        ? `\n…匹配过多，只显示前 ${hits.length} 行；请收窄 pattern/include 或调大 head_limit`
        : matchLines > hits.length
          ? `\n…共 ${matchLines} 行匹配，只显示前 ${hits.length} 行`
          : "";
      return { content: hits.join("\n") + more };
    }
    if (mode === "files") {
      if (fileHits.length === 0) return { content: `未匹配到 "${rawPattern}"（扫描 ${scannedFiles} 个文件）` };
      const more = matchedFiles > fileHits.length ? `\n…共 ${matchedFiles} 个文件匹配，只显示前 ${fileHits.length} 个` : "";
      return { content: fileHits.join("\n") + more };
    }
    if (countHits.length === 0) return { content: `未匹配到 "${rawPattern}"（扫描 ${scannedFiles} 个文件）` };
    return { content: `共 ${matchLines} 行 / ${matchedFiles} 个文件\n${countHits.join("\n")}` };
  },
};

export const globTool: Tool = {
  name: "glob",
  description:
    "按 glob 模式查找文件（如 **/*.ts、src/**/*.md、*.json），返回相对路径与大小，按最近修改排序。" +
    "找文件优先用它：比 list_dir 递归精确、比 grep 快。不含 / 的模式按文件名匹配。",
  risk: "read",
  // 只读工具可以并发：它们不改任何状态，彼此没有顺序依赖
  isConcurrencySafe: () => true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      pattern: { type: "string", description: "glob 模式，支持 ** / * / ? / {a,b}" },
      path: { type: "string", description: "搜索根目录，默认工作目录" },
      limit: { type: "integer", description: `最多返回多少条（默认 ${MAX_GLOB_DEFAULT}，上限 ${MAX_GLOB_LIMIT}）` },
    },
    required: ["pattern"],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const rawPattern = String(input.pattern ?? "").trim();
    if (!rawPattern) return { content: "错误：pattern 不能为空。", isError: true };
    const root = resolveIn(ctx.cwd, input.path as string | undefined);
    let st: fs.Stats;
    try {
      st = fs.statSync(root);
    } catch {
      return { content: `错误：路径不存在 —— ${root}`, isError: true };
    }
    if (!st.isDirectory()) return { content: `错误：${root} 不是目录（glob 需要一个搜索根目录）。`, isError: true };

    let matcher: ReturnType<typeof compileGlob>;
    try {
      matcher = compileGlob(rawPattern);
    } catch (err) {
      return { content: `错误：glob 模式非法 —— ${(err as Error).message}`, isError: true };
    }
    const limit = Math.min(
      MAX_GLOB_LIMIT,
      Math.max(1, Number(input.limit ?? MAX_GLOB_DEFAULT) || MAX_GLOB_DEFAULT),
    );
    const matches: Array<{ rel: string; size: number; mtimeMs: number }> = [];
    const scanned = walkFiles(root, (full) => {
      if (matches.length >= limit * 50) return; // 命中太多时不再收集（结果反正只显示前 limit 条）
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (!matcher.re.test(matcher.basenameOnly ? path.basename(full) : rel)) return;
      let size = 0;
      let mtimeMs = 0;
      try {
        const s = fs.statSync(full);
        size = s.size;
        mtimeMs = s.mtimeMs;
      } catch {
        /* ignore */
      }
      matches.push({ rel, size, mtimeMs });
    });

    if (matches.length === 0) {
      return { content: `未匹配到 "${rawPattern}"（在 ${root} 下扫描了 ${scanned} 个文件）` };
    }
    matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const kept = matches.slice(0, limit);
    const body = kept.map((m) => `${m.rel}  ${fmtSize(m.size)}`).join("\n");
    const more = matches.length > kept.length ? `\n…共 ${matches.length} 个匹配，已显示前 ${kept.length} 个（调大 limit 或收窄 pattern）` : "";
    return { content: `# ${root}\n${body}${more}` };
  },
};

export const multiEditTool: Tool = {
  name: "multi_edit",
  description:
    "对同一个文件做多处精确替换：读一次、写一次，按顺序应用。" +
    "任何一处 old_string 找不到、或不唯一（且没开 replace_all）→ 整体失败、文件不改。" +
    "同一文件要改多处时用它，比多次 edit_file 省 token，也不会改到一半。",
  risk: "write",
  sandboxAware: true,
  inputSchema: {
    type: "object",
    // 显式严格：未知参数直接报错，而不是让工具静默回落到默认值
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "文件路径" },
      edits: {
        type: "array",
        description: "按顺序应用的替换列表（至少 1 项）",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            old_string: { type: "string", description: "要被替换的原文，需唯一（replace_all=true 时除外）" },
            new_string: { type: "string", description: "替换后的内容" },
            replace_all: { type: "boolean", description: "是否替换全部出现，默认 false" },
          },
          required: ["old_string", "new_string"],
        },
      },
      sandbox_permissions: {
        type: "string",
        enum: ["workspace-write", "danger-full-access"],
        description: "仅当沙箱拒绝时填；必须与 justification 成对",
      },
      justification: { type: "string", description: "为什么需要升权（一句话）" },
    },
    required: ["path", "edits"],
  },
  async run(input, ctx): Promise<ToolOutcome> {
    const abs = resolveIn(ctx.cwd, input.path as string);
    const edits = input.edits;
    if (!Array.isArray(edits) || edits.length === 0) {
      return { content: "错误：edits 必须是非空数组。", isError: true };
    }
    if (!fs.existsSync(abs)) return { content: `错误：文件不存在 —— ${abs}`, isError: true };
    const gate = await sandboxWriteGate(abs, input as Record<string, unknown>, ctx);
    if (gate) return gate;
    if (fs.statSync(abs).isDirectory()) return { content: `错误：${abs} 是目录。`, isError: true };

    const original = fs.readFileSync(abs, "utf8");
    let text = original;
    for (let i = 0; i < edits.length; i++) {
      const edit = edits[i] as Record<string, unknown>;
      const oldS = String(edit.old_string ?? "");
      const newS = String(edit.new_string ?? "");
      if (oldS === "") return { content: `错误：第 ${i + 1} 处 old_string 为空。`, isError: true };
      const count = text.split(oldS).length - 1;
      if (count === 0) {
        return {
          content: `错误：第 ${i + 1} 处 old_string 找不到（前面的替换可能已改变上下文）。请先 read_file 确认原文。文件未改动。`,
          isError: true,
        };
      }
      if (count > 1 && edit.replace_all !== true) {
        return {
          content: `错误：第 ${i + 1} 处 old_string 出现 ${count} 次、不唯一。请扩大上下文使其唯一，或传 replace_all=true。文件未改动。`,
          isError: true,
        };
      }
      if (edit.replace_all === true) {
        text = text.split(oldS).join(newS);
      } else {
        const at = text.indexOf(oldS);
        text = text.slice(0, at) + newS + text.slice(at + oldS.length);
      }
    }
    try {
      fs.writeFileSync(abs, text, "utf8");
    } catch (err) {
      return { content: `错误：写入失败 —— ${(err as Error).message}`, isError: true };
    }
    const delta = text.length - original.length;
    return { content: `已修改 ${abs}（${edits.length} 处替换，${delta >= 0 ? "+" : ""}${delta} 字符）` };
  },
};
