/**
 * Web 端的审批通道。
 *
 * 循环在 policy 返回 "ask" 时会 `await approvals.ask(...)` —— 它真的停在那里等人。
 * 这里的实现把"人"换成浏览器上的按钮：
 *
 *   循环 await 一个 Promise  →  页面弹出确认卡  →  用户点批准/拒绝
 *                                          ↓
 *                              POST /api/approve {id}
 *                                          ↓
 *                                    Promise 解析
 *
 * ## 记住的粒度与寿命（抄 Claude Code 的那个细节）
 *
 * | 情况 | 记住什么 | 活多久 |
 * |---|---|---|
 * | 路径越界（带 escapePath） | **那个目录** | 本次会话（进程内存，运行结束即失效） |
 * | 执行类命令（risk=exec） | **那一条命令**（精确匹配） | **永久**（落盘 `sessions/approvals.json`） |
 * | 其他（无路径的写操作） | 工具名 + risk | 本次会话 |
 *
 * 为什么这样分：**文件修改的"位置"不可预测**（每次路径都不同，放行整类等于放行整个磁盘）；
 * 而**命令是可以枚举的**（`npm test` 就是那一条）。Claude 也是这个分法。
 */

import fs from "node:fs";
import path from "node:path";
import type { ApprovalChannel, ApprovalDecision, ApprovalRequest, ApprovalScope } from "../domain/index.ts";
import { isWithinRememberedDir, rememberRootFor } from "../adapters/policy.ts";

export interface PendingApproval {
  id: string;
  name: string;
  risk: string;
  input: Record<string, unknown>;
  reason: string;
  escapePath?: string;
  /** 这次审批可以按什么粒度记住（联网工具用它记住域名） */
  rememberScope?: ApprovalScope;
  createdAt: number;
}

export interface RememberScope {
  kind: "dir" | "command" | "tool" | "scope";
  /** 人类可读的说明，回填到工具结果里 */
  label: string;
  /** 永久（落盘）还是仅本次会话 */
  persistent: boolean;
}

export interface WebApprovalOptions {
  /** 超时自动拒绝，默认 5 分钟 */
  timeoutMs?: number;
  /** 永久规则文件；不提供则所有"记住"都只在本次会话内有效 */
  persistPath?: string;
}

interface PersistedRules {
  commands: string[];
}

export class WebApprovalChannel implements ApprovalChannel {
  readonly name = "web";
  private readonly pending = new Map<string, (d: ApprovalDecision) => void>();
  private readonly info = new Map<string, PendingApproval>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timeoutMs: number;
  private readonly persistPath?: string;

  /** 本次会话记住的目录（越界授权） */
  private readonly sessionDirs: string[] = [];
  /** 本次会话记住的工具（无路径的写操作） */
  private readonly sessionTools = new Set<string>();
  /** 本次会话记住的"范围"（联网工具的域名等） */
  private readonly sessionScopes = new Set<string>();
  /** 永久记住的命令 */
  private readonly rememberedCommands = new Set<string>();

  constructor(opts: WebApprovalOptions = {}) {
    this.timeoutMs = Math.max(50, opts.timeoutMs ?? 5 * 60_000);
    this.persistPath = opts.persistPath;
    this.loadPersisted();
  }

  async ask(req: ApprovalRequest): Promise<ApprovalDecision> {
    // 1) 越界路径：命中已授权目录就放行
    if (req.escapePath && isWithinRememberedDir(req.escapePath, this.sessionDirs)) {
      return { approved: true, reason: "已授权该目录（本次会话）" };
    }
    // 2) 执行类命令：命中永久规则就放行
    const cmd = this.commandOf(req);
    if (cmd && this.rememberedCommands.has(cmd)) {
      return { approved: true, reason: `已永久允许该命令：${cmd}` };
    }
    // 3) 记住了"范围"（例如某个域名）：同键直接放行
    if (req.rememberScope && this.sessionScopes.has(req.rememberScope.key)) {
      return { approved: true, reason: `已授权：${req.rememberScope.label}` };
    }
    // 4) 其余：记住过的工具名+risk
    if (!req.escapePath && this.sessionTools.has(this.toolKey(req))) {
      return { approved: true, reason: "已记住同类批准（本次会话）" };
    }

    this.info.set(req.id, {
      id: req.id,
      name: req.name,
      risk: req.risk,
      input: req.input,
      reason: req.reason,
      ...(req.escapePath ? { escapePath: req.escapePath } : {}),
      ...(req.rememberScope ? { rememberScope: req.rememberScope } : {}),
      createdAt: Date.now(),
    });

    return new Promise<ApprovalDecision>((resolve) => {
      this.pending.set(req.id, resolve);
      const timer = setTimeout(() => {
        this.settle(req.id, {
          approved: false,
          reason: `审批超时（${Math.round(this.timeoutMs / 1000)}s 无人响应）`,
        });
      }, this.timeoutMs);
      this.timers.set(req.id, timer);
    });
  }

  /**
   * 用户在页面上做了决定。
   * `remember` 只在批准时有意义；返回这次记住的作用域，方便回填给模型/日志。
   */
  settle(
    id: string,
    decision: ApprovalDecision,
    remember = false,
  ): { ok: boolean; scope?: RememberScope } {
    const resolve = this.pending.get(id);
    if (!resolve) return { ok: false };

    this.pending.delete(id);
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }

    const info = this.info.get(id);
    let scope: RememberScope | undefined;
    if (remember && info && decision.approved) {
      scope = this.remember(info);
    }
    this.info.delete(id);

    resolve(decision);
    return { ok: true, ...(scope ? { scope } : {}) };
  }

  /** 当前还在等用户点的那几个（页面刷新后靠它恢复确认卡）。 */
  list(): PendingApproval[] {
    return [...this.info.values()];
  }

  /** 运行结束/取消时清场：把所有等待解析成拒绝。 */
  denyAll(reason: string): number {
    const ids = [...this.pending.keys()];
    for (const id of ids) this.settle(id, { approved: false, reason });
    return ids.length;
  }

  /** 给页面显示用：这一条点"记住"会记住什么。 */
  describeScope(req: { risk: string; escapePath?: string; input: Record<string, unknown>; rememberScope?: ApprovalScope }): RememberScope {
    if (req.rememberScope) return { kind: "scope", label: req.rememberScope.label, persistent: req.rememberScope.persistent === true };
    if (req.escapePath) {
      const root = rememberRootFor(req.escapePath);
      return { kind: "dir", label: `允许目录 ${root}（本次会话）`, persistent: false };
    }
    const cmd = this.commandOf({ risk: req.risk, input: req.input } as ApprovalRequest);
    if (cmd) return { kind: "command", label: `总是允许命令 ${cmd}（永久）`, persistent: true };
    return { kind: "tool", label: "总是允许该工具（本次会话）", persistent: false };
  }

  // ─────────────────────── 内部 ───────────────────────

  private remember(info: PendingApproval): RememberScope {
    if (info.rememberScope) {
      this.sessionScopes.add(info.rememberScope.key);
      return { kind: "scope", label: info.rememberScope.label, persistent: info.rememberScope.persistent === true };
    }
    if (info.escapePath) {
      const root = rememberRootFor(info.escapePath);
      if (!this.sessionDirs.includes(root)) this.sessionDirs.push(root);
      return { kind: "dir", label: `允许目录 ${root}（本次会话）`, persistent: false };
    }
    const cmd = this.commandOf(info as unknown as ApprovalRequest);
    if (cmd) {
      this.rememberedCommands.add(cmd);
      this.savePersisted();
      return { kind: "command", label: `总是允许命令 ${cmd}（永久）`, persistent: true };
    }
    const key = `${info.name}:${info.risk}`;
    this.sessionTools.add(key);
    return { kind: "tool", label: "总是允许该工具（本次会话）", persistent: false };
  }

  private toolKey(req: ApprovalRequest): string {
    return `${req.name}:${req.risk}`;
  }

  /** 只有 exec 类、且有 command 字符串时才谈"永久记住命令"。 */
  private commandOf(req: { risk: string; input: Record<string, unknown> }): string | undefined {
    if (req.risk !== "exec") return undefined;
    const raw = req.input.command ?? req.input.cmd;
    if (typeof raw !== "string") return undefined;
    const cmd = raw.trim().replace(/\s+/g, " ");
    return cmd.length > 0 && cmd.length <= 200 ? cmd : undefined;
  }

  private loadPersisted(): void {
    if (!this.persistPath) return;
    try {
      const raw = fs.readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as PersistedRules;
      for (const c of parsed.commands ?? []) this.rememberedCommands.add(String(c));
    } catch {
      /* 首次运行没有文件，正常 */
    }
  }

  private savePersisted(): void {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const data: PersistedRules = { commands: [...this.rememberedCommands] };
      fs.writeFileSync(this.persistPath, JSON.stringify(data, null, 2), "utf8");
    } catch {
      /* 落盘失败不影响审批本身 */
    }
  }
}
