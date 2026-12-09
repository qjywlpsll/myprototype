/**
 * leader 侧的员工工具（staff_*）。
 *
 * 工具只是控制器的一层壳：真正的会话/记忆/唤醒在 `runtime.ts`。
 * 默认只在 `staff.enabled=true` 且主级 agent 上注册（能力=工具存在）。
 */

import type { Tool } from "../domain/index.ts";
import type { Employee } from "./types.ts";

/** leader 能对员工做的事。runtime 实现，工具层只调用。 */
export interface StaffController {
  list(): Employee[];
  hire(input: { name: string; role: string; brief?: string }): { ok: true; employee: Employee } | { ok: false; error: string };
  send(nameOrId: string, text: string): { ok: boolean; message: string };
  status(nameOrId: string): Employee | undefined;
  retire(nameOrId: string): { ok: boolean; message: string };
  rebind(nameOrId: string, target: string): { ok: true; employee: Employee } | { ok: false; error: string };
}

export function createStaffTools(controller: StaffController): Tool[] {
  const hire: Tool = {
    name: "staff_hire",
    description:
      "雇佣一个**长期员工**（不是子代理）：它会有一个独立会话、独立日志和独立记忆，用户可以在左侧查看它的全过程。" +
      "适合长期负责一件事 / 需要留档 / 需要用户随时查看的任务；一次性的并行活请用 subagent。",
    // 只改宿主状态（员工注册表/会话），不碰外部世界 —— 与 todo_write / create_goal 同一口径；
    // 员工自己执行工具时另受 staff.policy 约束（默认 allow）。
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "显示名（可以中文，如「小明」）；同名不能重复" },
        role: {
          type: "string",
          description: "岗位：research（调研）/ dev（开发）/ general（通用）/ explore（只读检索）/ plan（规划）/ sales（销售）",
        },
        brief: {
          type: "string",
          description: "可选：入职时交代的第一件事（会作为它的第一条消息）。不写则等 staff_message 派活",
        },
      },
      required: ["name", "role"],
    },
    async run(input): Promise<{ content: string; isError?: boolean }> {
      const result = controller.hire({
        name: String(input.name ?? "").trim(),
        role: String(input.role ?? "").trim(),
        ...(input.brief ? { brief: String(input.brief) } : {}),
      });
      if (!result.ok) return { content: `雇佣失败：${result.error}`, isError: true };
      const e = result.employee;
      return {
        content:
          `已雇佣员工：${e.name}（${e.roleLabel}）\n` +
          `内部 id：${e.id} · 独立会话：${e.sessionId}\n` +
          (e.brief ? "入职第一件事已派给它。" : "它现在空闲，用 staff_message 派活。"),
      };
    },
  };

  const list: Tool = {
    name: "staff_list",
    description: "列出你的员工：名字、岗位、状态（idle/working/offline）、当前任务、会话 id。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    async run(): Promise<{ content: string }> {
      const rows = controller.list();
      if (rows.length === 0) return { content: "你还没有员工。用 staff_hire 雇一个。" };
      return {
        content: rows
          .map(
            (e) =>
              `- ${e.name}（${e.id} · ${e.roleLabel}）状态：${e.status} · 当前任务：${e.currentTask ?? "—"} · 会话：${e.sessionId}`,
          )
          .join("\n"),
      };
    },
  };

  const message: Tool = {
    name: "staff_message",
    description:
      "给员工派活/发消息。它会用自己的独立会话干活；**只有它自己决定汇报时**才会给你回消息（不是每轮都回）。" +
      "写清：目标、输入、验收标准、边界。",
    // 只改宿主状态（员工注册表/会话），不碰外部世界 —— 与 todo_write / create_goal 同一口径；
    // 员工自己执行工具时另受 staff.policy 约束（默认 allow）。
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "员工显示名或内部 id" },
        text: { type: "string", description: "任务说明：目标 / 输入 / 验收标准 / 边界" },
      },
      required: ["name", "text"],
    },
    async run(input): Promise<{ content: string; isError?: boolean }> {
      const result = controller.send(String(input.name ?? "").trim(), String(input.text ?? ""));
      return result.ok ? { content: result.message } : { content: result.message, isError: true };
    },
  };

  const status: Tool = {
    name: "staff_status",
    description: "看某个员工的详细状态：岗位、会话 id、当前任务、最近活动时间。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string", description: "员工显示名或内部 id" } },
      required: ["name"],
    },
    async run(input): Promise<{ content: string; isError?: boolean }> {
      const e = controller.status(String(input.name ?? "").trim());
      if (!e) return { content: "没有这个员工。", isError: true };
      return {
        content:
          `${e.name}（${e.id} · ${e.roleLabel}）\n` +
          `状态：${e.status}\n当前任务：${e.currentTask ?? "—"}\n` +
          `独立会话：${e.sessionId}\n入职：${e.createdAt}\n最近活动：${e.lastActiveAt}` +
          (e.brief ? `\n入职说明：${e.brief}` : ""),
      };
    },
  };

  const retire: Tool = {
    name: "staff_retire",
    description: "销毁一个员工（不再出现在列表、不能再派活）。它的会话日志仍留在磁盘上可查。",
    // 只改宿主状态（员工注册表/会话），不碰外部世界 —— 与 todo_write / create_goal 同一口径；
    // 员工自己执行工具时另受 staff.policy 约束（默认 allow）。
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string", description: "员工显示名或内部 id" } },
      required: ["name"],
    },
    async run(input): Promise<{ content: string; isError?: boolean }> {
      const result = controller.retire(String(input.name ?? "").trim());
      return result.ok ? { content: result.message } : { content: result.message, isError: true };
    },
  };

  const rebind: Tool = {
    name: "staff_rebind",
    description:
      "改员工的汇报对象（leader 会话）。target 传 \"active\" 表示跟随当前活动主会话（新开会话自动跟过去）；" +
      "传具体 session id 表示固定投递到那个会话（不是当前会话时先持久排队，等它下一轮注入）。" +
      "用于用户新开会话后，指定员工向哪个人格/会话汇报。" +
      "（跨会话定向投递由 Web 宿主支持；CLI 单进程仍投给当前 leader。）",
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "员工显示名或内部 id" },
        target: {
          type: "string",
          description: "\"active\" = 跟随当前会话；或一个主会话 id（sessions/s_*.jsonl 的 id）",
        },
      },
      required: ["name", "target"],
    },
    async run(input): Promise<{ content: string; isError?: boolean }> {
      const result = controller.rebind(String(input.name ?? "").trim(), String(input.target ?? ""));
      if (!result.ok) return { content: `改绑失败：${result.error}`, isError: true };
      const target = result.employee.reportTo ?? "active";
      return {
        content:
          `已把「${result.employee.name}」的汇报对象改为：${target === "active" ? "跟随当前会话" : target}` +
          (target === "active" ? "（新开会话会自动跟过去）" : "（不是当前会话时，汇报会排队等该会话下一轮）"),
      };
    },
  };

  return [hire, list, message, status, retire, rebind];
}
