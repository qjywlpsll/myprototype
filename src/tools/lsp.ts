/**
 * `lsp` 工具（1.5）：语义诊断 + 四个只读导航操作。
 *
 * 对照官方后的形状（两家都是"单工具 + operation"）：
 *
 *   operation = diagnostics | goToDefinition | findReferences | goToImplementation | hover
 *
 * 和两家官方的分工差异（值得记住）：
 *   - **诊断**：DSH 明确不做；Claude Code 做成"被动 attachment"；我们做成**按需操作**
 *     （改完代码主动问一次，零常态 token）；
 *   - **导航**：两家都做成工具（DSH 4 个、Claude 9 个），我们抄 DSH 的封闭四件套。
 *
 * 三条硬约定：
 *   1. **行号列号 1-based**（编辑器里看到的），协议 0-based 由这里转换；
 *   2. **空结果是成功**（"到此为止没有定义/没有引用"是答案，不是失败）；
 *   3. **错误带码**：`LSP_UNAVAILABLE` / `LSP_UNSUPPORTED_OPERATION` … 让模型知道
 *      "换手段"还是"可以重试"（自然语言错误会被它理解成"再试一次"）。
 */

import path from "node:path";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import type { LspManager } from "../lsp/manager.ts";
import type { LspOperation } from "../lsp/client.ts";
import { LspError, explainLspError } from "../lsp/errors.ts";
import type { Emit, Tool, ToolOutcome } from "../domain/index.ts";

const OPERATIONS = ["diagnostics", "goToDefinition", "findReferences", "goToImplementation", "hover"] as const;
type Operation = (typeof OPERATIONS)[number];

const NAV_OPERATIONS: ReadonlySet<Operation> = new Set(["goToDefinition", "findReferences", "goToImplementation", "hover"]);

const MAX_DIAGNOSTICS = 50;
const MAX_MESSAGE_CHARS = 240;
const MAX_LOCATIONS = 100;
const MAX_RESULT_CHARS = 16_000;
const MAX_HOVER_CHARS = 4_000;

const SEVERITY_LABEL: Record<number, string> = { 1: "error", 2: "warning", 3: "info", 4: "hint" };

export interface LspToolOptions {
  manager: LspManager;
  emit?: Emit;
}

/** 0-based LSP 位置 → 1-based 显示（编辑器里看到的那种）。 */
export function formatDiagnostic(diag: {
  range: { start: { line: number; character: number } };
  severity?: number;
  message: string;
  code?: string | number;
  source?: string;
}): string {
  const line = diag.range.start.line + 1;
  const column = diag.range.start.character + 1;
  const severity = SEVERITY_LABEL[diag.severity ?? 1] ?? "error";
  const code = diag.code !== undefined ? ` ${diag.code}` : "";
  const source = diag.source ? ` [${diag.source}]` : "";
  const message = diag.message.split(/\r?\n/)[0] ?? "";
  const clipped = message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS)}…` : message;
  return `${line}:${column}  ${severity}${code}: ${clipped}${source}`;
}

/** 位置结果 → `path:line:column`（1-based），按文件分组；超过上限给省略标记。 */
export function formatLocations(
  locations: ReadonlyArray<{ uri: string; range: { start: { line: number; character: number } } }>,
  opts: { cwd: string; maxLocations?: number; maxChars?: number },
): string {
  const maxLocations = opts.maxLocations ?? MAX_LOCATIONS;
  const maxChars = opts.maxChars ?? MAX_RESULT_CHARS;
  const shown = locations.slice(0, maxLocations);
  const byFile = new Map<string, string[]>();
  for (const location of shown) {
    const display = displayPath(location.uri, opts.cwd);
    const entry = `${display}:${location.range.start.line + 1}:${location.range.start.character + 1}`;
    const list = byFile.get(display) ?? [];
    list.push(entry);
    byFile.set(display, list);
  }
  const lines: string[] = [];
  for (const [file, entries] of byFile) {
    lines.push(`## ${file}`);
    for (const entry of entries) lines.push(`- ${entry}`);
  }
  let text = lines.join("\n");
  const notes: string[] = [];
  if (locations.length > maxLocations) {
    notes.push(`[只显示前 ${maxLocations} 个位置，共 ${locations.length} 个]`);
  }
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n…[结果过长，已截断]`;
  }
  return [text, ...notes].filter(Boolean).join("\n");
}

/** file:// URI → 相对 cwd 的路径（跨盘或非 file URI 原样返回）。 */
export function displayPath(uri: string, cwd: string): string {
  let local: string;
  try {
    local = uri.startsWith("file:") ? decodeURIComponent(uri.slice("file:///".length)) : uri;
  } catch {
    return uri;
  }
  local = local.replace(/^\/(?=[A-Za-z]:)/, "").split("/").join(path.sep);
  if (!path.isAbsolute(local)) return uri;
  const rel = path.relative(path.resolve(cwd), local);
  return rel.startsWith("..") || path.isAbsolute(rel) ? local.split(path.sep).join("/") : rel.split(path.sep).join("/");
}

function formatHover(hover: string | undefined): string {
  if (!hover) return "（这里没有悬停信息：可能不在符号上）";
  const clipped = hover.length > MAX_HOVER_CHARS ? `${hover.slice(0, MAX_HOVER_CHARS)}\n…[悬停内容过长，已截断]` : hover;
  return clipped;
}

function errorOutcome(err: unknown, context: string): ToolOutcome {
  if (err instanceof LspError) {
    return {
      content: `错误：${context} —— ${err.message}\n（${err.code}）${explainLspError(err.code)}`,
      isError: true,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { content: `错误：${context} —— ${message}`, isError: true };
}

export function createLspTool(opts: LspToolOptions): Tool {
  return {
    name: "lsp",
    description:
      "用语言服务器做**语义**查询：诊断（类型错误/未定义符号）、转到定义、查引用、查实现、悬停文档。" +
      "文本搜索分不清同名函数、接口实现、推断类型时用它；普通找字符串仍用 grep。改完代码先跑 diagnostics 自检。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.TOOL_LSP,
      render: () =>
        `关于语义查询（lsp）：
- 操作：\`diagnostics\`（改完代码自检，比 grep 准）/ \`goToDefinition\` / \`findReferences\`（含声明）/ \`goToImplementation\` / \`hover\`。
- 导航操作要 \`line\` 与 \`character\`，都是 **1-based**（编辑器里看到的行号/列号），且必须落在符号上；空结果是正常答案。
- 普通找字符串、找文件请用 grep/list_dir；**同名符号、接口实现、推断类型**这类语义问题才用 lsp。
- 错误带码：\`LSP_UNAVAILABLE\`（没配服务器）/ \`LSP_UNSUPPORTED_OPERATION\`（服务器不支持）→ **不要重试**，换手段或告诉用户；\`LSP_TIMEOUT\` / \`LSP_SERVER_EXITED\` 可以稍后重试一次。
- 结果里的行号是**编辑器行号**（1 开始）。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        operation: {
          type: "string",
          enum: [...OPERATIONS],
          description: "要做什么",
        },
        path: { type: "string", description: "文件（相对工作目录或绝对路径）" },
        line: { type: "integer", description: "光标行号，1-based（导航操作必填）" },
        character: { type: "integer", description: "光标列号，1-based（导航操作必填）" },
        timeout_ms: { type: "integer", description: "超时毫秒（默认沿用服务器配置）" },
      },
      required: ["operation", "path"],
    },
    async run(input, ctx): Promise<ToolOutcome> {
      const operation = String(input.operation ?? "").trim() as Operation;
      if (!OPERATIONS.includes(operation)) {
        return {
          content: `错误：operation 必须是 ${OPERATIONS.join(" / ")} 之一（收到 ${JSON.stringify(input.operation)}）`,
          isError: true,
        };
      }
      const rawPath = String(input.path ?? "").trim();
      if (!rawPath) return { content: "错误：path 不能为空。", isError: true };
      const abs = path.resolve(ctx.cwd, rawPath);
      const display = path.relative(ctx.cwd, abs).split(path.sep).join("/") || abs;

      if (!opts.manager.hasServers) {
        return {
          content:
            "错误：没有配置任何语言服务器（config.json → lspServers），所以语义查询不可用。\n" +
            "（LSP_UNAVAILABLE）不要重试；先用 grep / run_shell 的编译或测试命令代替，或让用户配置服务器。",
          isError: true,
        };
      }

      // ── 诊断 ──
      if (operation === "diagnostics") {
        const started = Date.now();
        try {
          const result = await opts.manager.diagnosticsFor(abs, {
            ...(input.timeout_ms !== undefined ? { timeoutMs: Number(input.timeout_ms) } : {}),
          });
          const ms = Date.now() - started;
          const errors = result.diagnostics.filter((d) => (d.severity ?? 1) === 1).length;
          const warnings = result.diagnostics.filter((d) => d.severity === 2).length;
          const others = result.diagnostics.length - errors - warnings;
          const shown = result.diagnostics.slice(0, MAX_DIAGNOSTICS);
          const head =
            result.diagnostics.length === 0
              ? `[✓ 没有诊断 · ${display} · ${result.server} · ${result.kind} · ${ms}ms]`
              : `[✗ 有诊断 · ${display} · ${result.server} · ${errors} error / ${warnings} warning${
                  others > 0 ? ` / ${others} info+hint` : ""
                } · ${result.kind} · ${ms}ms]`;
          const notes: string[] = [];
          if (result.timedOut) {
            notes.push("[注：等待超时，服务器可能还没分析完 —— 结果**可能不全**，不要当成「没问题」]");
          }
          if (result.diagnostics.length > MAX_DIAGNOSTICS) {
            notes.push(`[只显示前 ${MAX_DIAGNOSTICS} 条，共 ${result.diagnostics.length} 条]`);
          }
          const body = shown.map((d) => formatDiagnostic(d)).join("\n");
          return {
            content: [head, ...notes, body].filter(Boolean).join("\n"),
            ...(errors > 0 ? { isError: true } : {}),
          };
        } catch (err) {
          return errorOutcome(err, `语义诊断失败（${display}）`);
        }
      }

      // ── 导航 ──
      const line = Number(input.line);
      const character = Number(input.character);
      if (!Number.isInteger(line) || line < 1 || !Number.isInteger(character) || character < 1) {
        return {
          content:
            `错误：${operation} 需要 line 与 character，且都是 1-based 的正整数` +
            `（收到 line=${JSON.stringify(input.line)}, character=${JSON.stringify(input.character)}）。\n` +
            "（LSP_INVALID_ARGS）修正参数再调。",
          isError: true,
        };
      }
      const started = Date.now();
      try {
        const result = await opts.manager.navigationFor(
          abs,
          operation as LspOperation,
          { line: line - 1, character: character - 1 },
          { ...(input.timeout_ms !== undefined ? { timeoutMs: Number(input.timeout_ms) } : {}) },
        );
        const ms = Date.now() - started;
        opts.emit?.("lsp/navigate", {
          server: result.server,
          operation,
          file: display,
          count: result.kind === "locations" ? result.locations.length : undefined,
          ms,
        });
        const where = `${display}:${line}:${character}`;
        if (result.kind === "hover") {
          return { content: `[hover · ${where} · ${result.server} · ${ms}ms]\n${formatHover(result.hover)}` };
        }
        if (result.locations.length === 0) {
          return { content: `[${operation} · ${where} · ${result.server} · ${ms}ms]\n（没有结果：这个位置可能不在符号上，或确实没有对应位置）` };
        }
        return {
          content: [
            `[${operation} · ${where} · ${result.server} · ${result.locations.length} 个位置 · ${ms}ms]`,
            formatLocations(result.locations, { cwd: ctx.cwd }),
          ].join("\n"),
        };
      } catch (err) {
        return errorOutcome(err, `${operation} 失败（${display}:${line}:${character}）`);
      }
    },
  };
}
