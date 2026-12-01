/**
 * 审批通道。
 *
 * 这是"循环可挂起"的落地点：policy 返回 ask 时，loop 会 await 这里的 promise，
 * 在那之前它什么都不做。换实现（Web、脚本、自动批准）不需要碰 loop。
 */

import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { ApprovalChannel, ApprovalDecision, ApprovalRequest } from "../domain/index.ts";

export class StdinApprovalChannel implements ApprovalChannel {
  readonly name = "cli";
  private readonly remembered = new Set<string>();
  private rl?: readline.Interface;

  /** 有"记住范围"就按它（例如域名），否则按 工具名+风险。 */
  private key(req: ApprovalRequest): string {
    return req.rememberScope?.key ?? `${req.name}:${req.risk}`;
  }

  async ask(req: ApprovalRequest): Promise<ApprovalDecision> {
    if (this.remembered.has(this.key(req))) {
      return { approved: true, reason: "已记住同类批准" };
    }
    if (!stdin.isTTY) {
      return { approved: false, reason: "非交互环境，默认拒绝（把 policy 改成 allow 可放行）" };
    }
    this.rl ??= readline.createInterface({ input: stdin, output: stdout });
    const hint = req.rememberScope ? "[y/N/a=记住这个范围]" : "[y/N/a=总是]";
    const ans = (await this.rl.question(`  批准 ${req.name} [${req.risk}]？${hint} `)).trim().toLowerCase();
    if (ans === "a") {
      this.remembered.add(this.key(req));
      return { approved: true, reason: req.rememberScope ? `用户批准（记住：${req.rememberScope.label}）` : "用户批准（记住同类）" };
    }
    if (ans === "y") return { approved: true, reason: "用户批准" };
    return { approved: false, reason: "用户拒绝" };
  }

  close(): void {
    this.rl?.close();
    this.rl = undefined;
  }
}

export class AutoApproveChannel implements ApprovalChannel {
  readonly name = "auto";
  async ask(): Promise<ApprovalDecision> {
    return { approved: true, reason: "自动批准" };
  }
}

export class DenyAllChannel implements ApprovalChannel {
  readonly name = "deny-all";
  async ask(req: ApprovalRequest): Promise<ApprovalDecision> {
    return { approved: false, reason: `非交互环境，拒绝 ${req.name}` };
  }
}
