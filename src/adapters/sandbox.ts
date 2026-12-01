/**
 * 沙箱平台后端（阶段 3.3）。
 *
 * 对齐 DSH 的平台后端分工：Linux bwrap / macOS sandbox-exec（我们不做 Windows ACL，
 * 因为那需要 koffi FFI——用户决策）。没有可用后端时 **fail-closed**：
 * 受限模式下 shell 直接以 SANDBOX_UNAVAILABLE 拒绝，绝不假装沙箱。
 */

import fs from "node:fs";
import path from "node:path";
import type { SandboxMode } from "../domain/index.ts";
import { SandboxError } from "../core/sandbox.ts";

export type SandboxBackend = "bwrap" | "sandbox-exec" | "none";

function onPath(binary: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return undefined;
}

/** 探测本机可用的沙箱后端（对齐 DSH：Linux 优先 bwrap，macOS seatbelt）。 */
export function detectBackend(): SandboxBackend {
  if (process.platform === "linux" && onPath("bwrap")) return "bwrap";
  if (process.platform === "darwin" && (onPath("sandbox-exec") || fs.existsSync("/usr/bin/sandbox-exec"))) {
    return "sandbox-exec";
  }
  // 原生 Windows 没有零依赖后端（DSH 用受限令牌+ACL，需要 FFI；Claude Code 也不支持）
  return "none";
}

export interface WrappedCommand {
  file: string;
  args: string[];
  backend: SandboxBackend;
}

/**
 * 把一条 shell 命令包进沙箱。
 *
 * - danger-full-access：原样执行，不咨询后端（对齐 DSH）；
 * - read-only：bwrap 下根只读（/dev/null 可写）；否则 throw SANDBOX_UNAVAILABLE；
 * - workspace-write：工作区 + /tmp 可写，其余只读；
 * - 没有后端（含 Windows）：受限模式一律 fail-closed。
 */
export function wrapShellCommand(
  mode: SandboxMode,
  workspaceRoot: string,
  inner: { file: string; args: string[] },
): WrappedCommand {
  if (mode === "danger-full-access") return { ...inner, backend: detectBackend() };
  const backend = detectBackend();
  if (backend === "none") {
    throw new SandboxError(
      "SANDBOX_UNAVAILABLE",
      `当前平台没有可用的沙箱后端（${process.platform}），受限模式（${mode}）下拒绝执行 shell；` +
        `如需非沙箱执行，请显式配置 shellSandbox=false（等价 DSH 挂载 bash-local，审批即边界）`,
    );
  }
  if (backend === "bwrap") {
    const args = [
      "--die-with-parent",
      "--ro-bind", "/", "/",
      ...(mode === "workspace-write"
        ? ["--bind", path.resolve(workspaceRoot), path.resolve(workspaceRoot), "--tmpfs", "/tmp"]
        : []),
      "--dev", "/dev",
      "--proc", "/proc",
      "--chdir", path.resolve(workspaceRoot),
      "--",
      inner.file,
      ...inner.args,
    ];
    return { file: "bwrap", args, backend };
  }
  // macOS sandbox-exec：deny default + 允许进程/读取；仅工作区与 /tmp 可写
  const profile = [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow file-read*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    mode === "workspace-write"
      ? `(allow file-write* (subpath ${JSON.stringify(path.resolve(workspaceRoot))}) (subpath "/tmp") (subpath "/private/tmp") (literal "/dev/null"))`
      : '(allow file-write* (literal "/dev/null"))',
  ].join("\n");
  return { file: "sandbox-exec", args: ["-p", profile, inner.file, ...inner.args], backend };
}
