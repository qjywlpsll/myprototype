/**
 * 触发层工具（leader 侧）：管理定时生产者、查看触发事件。
 *
 * 设计约束（07 稿）：
 *   - 定时器只负责"到点产出一条触发事件 → 任务"，**不是自检**；所以必须带完整任务书与验收；
 *   - 外部事件（文件投递/webhook）会自动进任务板，leader 只需要能查"最近触发了什么、为什么被忽略"；
 *   - 不给 AI 任意创建"监听器类型"的能力（防自激）：只能创建定时器，不能创建任意事件源。
 */

import type { Tool } from "../domain/index.ts";
import type { TaskPriority } from "../team/task-types.ts";
import type { TriggerService } from "./service.ts";

export function createTriggerTools(service: TriggerService): Tool[] {
  const timerCreate: Tool = {
    name: "trigger_timer_create",
    description:
      "创建一个**定时生产者**：到点后把一条任务书写进任务板（不是直接跑模型、不是自检）。" +
      "任务书必须自包含：目标/输入/验收标准。every_minutes 与 at 二选一。" +
      "适合'每天 9 点让小 X 做一次汇总'这类有明确产出的重复工作；不要建'看看有没有事'的定时器。",
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", description: "定时器名字（动作+对象）" },
        description: { type: "string", description: "任务书：目标/输入/边界（每次触发原样写进任务板）" },
        acceptance: { type: "array", items: { type: "string" }, description: "验收标准（至少 1 条可判定）" },
        assignee: { type: "string", description: "可选：固定交给某个员工（显示名或内部 id）" },
        role: { type: "string", description: "可选：按岗位匹配（research/dev/general/explore/plan/sales）" },
        every_minutes: { type: "integer", description: "周期触发间隔（分钟，>=1）；与 at 二选一" },
        at: { type: "string", description: "一次性触发时间（ISO，如 2026-12-06T09:00:00+08:00）；与 every_minutes 二选一" },
        verify: { type: "boolean", description: "可选：任务完成需要你 task_verify 验收" },
        token_budget: { type: "integer", description: "可选：每次任务的 token 预算" },
        write_scopes: { type: "array", items: { type: "string" }, description: "可选：允许改的文件/目录前缀" },
      },
      required: ["title", "description", "acceptance"],
    },
    async run(input) {
      const every = input.every_minutes !== undefined ? Number(input.every_minutes) : undefined;
      const at = input.at ? String(input.at) : undefined;
      if (every !== undefined && (!Number.isInteger(every) || every < 1)) {
        return { content: "错误：every_minutes 必须是 >=1 的整数", isError: true };
      }
      const priority = Number(input.priority ?? 1);
      const result = service.addTimer({
        title: String(input.title ?? ""),
        spec: {
          title: String(input.title ?? ""),
          description: String(input.description ?? ""),
          acceptance: Array.isArray(input.acceptance) ? (input.acceptance as unknown[]).map((s) => String(s)) : [],
          ...(input.assignee ? { assignee: String(input.assignee) } : {}),
          ...(input.role ? { role: String(input.role) } : {}),
          ...(Number.isFinite(priority) ? { priority: Math.min(3, Math.max(0, priority)) as TaskPriority } : {}),
          ...(input.verify === true ? { verify: true } : {}),
          ...(input.token_budget !== undefined ? { tokenBudget: Number(input.token_budget) } : {}),
          ...(Array.isArray(input.write_scopes) ? { writeScopes: (input.write_scopes as unknown[]).map((s) => String(s)) } : {}),
        },
        ...(every !== undefined ? { everyMs: every * 60_000 } : {}),
        ...(at ? { at } : {}),
      });
      if (!result.ok) return { content: `创建失败：${result.error}`, isError: true };
      return {
        content:
          `已创建定时生产者：${result.timer.id}\n` +
          `下一次触发：${result.timer.nextAt}${result.timer.everyMs ? `（每 ${Math.round(result.timer.everyMs / 60_000)} 分钟）` : "（一次性）"}\n` +
          "到点只会写任务板，不会直接叫醒模型；员工空闲时派发器会接。",
      };
    },
  };

  const timerList: Tool = {
    name: "trigger_timer_list",
    description: "列出定时生产者（含下一次触发时间、已触发次数、是否启用）。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    async run() {
      const timers = service.listTimers();
      if (timers.length === 0) return { content: "没有定时生产者。" };
      return {
        content: timers
          .map(
            (t) =>
              `- ${t.id} ${t.title} · ${t.enabled ? "启用" : "停用"} · next=${t.nextAt} · fired=${t.firedCount}` +
              `${t.everyMs ? ` · 每 ${Math.round(t.everyMs / 60_000)} 分钟` : " · 一次性"}`,
          )
          .join("\n"),
      };
    },
  };

  const timerCancel: Tool = {
    name: "trigger_timer_cancel",
    description: "取消一个定时生产者（不再产生新任务；已产生的任务不受影响）。",
    risk: "read",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string", description: "定时器 id（tm_…）" } },
      required: ["id"],
    },
    async run(input) {
      const id = String(input.id ?? "").trim();
      const ok = service.removeTimer(id);
      return ok ? { content: `已取消 ${id}。` } : { content: `没有这个定时器：${id}`, isError: true };
    },
  };

  const triggerList: Tool = {
    name: "trigger_list",
    description:
      "查看最近的触发事件（文件投递/webhook/定时器）及其结果：routed（已建任务）/ignored（规则门拒绝，带原因）/failed。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: { type: "string", description: "可选：只看 routed / ignored / failed" },
        limit: { type: "integer", description: "最多几条（默认 20）" },
      },
    },
    async run(input) {
      const status = input.status ? ([String(input.status)] as never) : undefined;
      const events = service.store.list({
        ...(status ? { status } : {}),
        limit: Math.max(1, Math.min(50, Number(input.limit ?? 20))),
      });
      if (events.length === 0) return { content: "最近没有触发事件。" };
      return {
        content: events
          .map(
            (e) =>
              `- ${e.id} [${e.status}] ${e.source}/${e.kind} ${e.receivedAt}` +
              `${e.taskId ? ` → ${e.taskId}` : ""}${e.reason ? ` · ${e.reason}` : ""}`,
          )
          .join("\n"),
      };
    },
  };

  return [timerCreate, timerList, timerCancel, triggerList];
}
