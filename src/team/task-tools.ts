/**
 * 任务工具（leader 与员工共用一套实现，按 actor 收窄动作）。
 *
 * leader：task_create / task_list / task_get / task_cancel
 * 员工：  task_list（只看自己的）/ task_get（只看自己的）/ task_ack / task_fail / task_progress
 *
 * 为什么 ack/fail 必须带 token：派发是"至少一次"的，旧派发可能还活着；
 * token 绑定租约，旧轮次不能把新租约的任务标完成（幂等 + 防重复执行）。
 *
 * risk 口径：任务工具只改宿主状态（任务库），不碰外部世界 —— 与 todo_write / create_goal 同口径；
 * 员工执行具体动作时仍受 policy 约束。
 */

import type { Emit, Tool } from "../domain/index.ts";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import type { TaskStore } from "./task-store.ts";
import type { TaskEvidence, TaskStatus, TeamTask } from "./task-types.ts";

export interface TaskToolActor {
  kind: "lead" | "member";
  /** 员工 slug；leader 用 "lead" */
  id: string;
  /** 显示名 */
  name: string;
}

export interface TaskToolOptions {
  store: TaskStore;
  actor: TaskToolActor;
  /** 任务状态变化后唤醒派发器（可选；宿主注入） */
  kick?: () => void;
  /** 通知 leader（可选；员工 ack/fail 时用） */
  notify?: (text: string) => void;
  emit?: Emit;
}

const STATUS_ICON: Record<TaskStatus, string> = {
  pending: "⏳",
  claimed: "📥",
  working: "🔨",
  waiting_human: "🙋",
  review: "🔍",
  completed: "✅",
  failed: "⚠️",
  canceled: "🚫",
  dead: "💀",
};

function brief(task: TeamTask): string {
  const owner = task.ownerName ? ` → ${task.ownerName}` : task.assignee ? ` → ${task.assignee}(待命中)` : "";
  const deps = task.dependencies.length > 0 ? ` ⟵ ${task.dependencies.join(",")}` : "";
  const attempts = task.attempts > 0 ? ` [${task.attempts}/${task.maxAttempts}]` : "";
  return `${STATUS_ICON[task.status]} ${task.id} ${task.title}${owner}${deps}${attempts}`;
}

function detail(task: TeamTask): string {
  const lines = [
    `${STATUS_ICON[task.status]} ${task.id} · ${task.status} · revision=${task.revision}`,
    `标题：${task.title}`,
    `目标：\n${task.description}`,
    `验收标准：\n${task.acceptance.map((a, i) => `  ${i + 1}. ${a}`).join("\n")}`,
    `执行者：${task.ownerName ?? "—"}（指派：${task.assignee ?? "按角色匹配"}）`,
    `优先级：${task.priority} · 尝试：${task.attempts}/${task.maxAttempts} · 创建：${task.createdAt}`,
    `依赖：${task.dependencies.length > 0 ? task.dependencies.join("、") : "无"}`,
    `写域：${task.writeScopes.length > 0 ? task.writeScopes.join("、") : "只读"}`,
  ];
  if (task.lease) lines.push(`租约：${task.lease.owner} until ${task.lease.until}`);
  if (task.verify) lines.push(`验收：需要 leader task_verify（reviewer=${task.reviewer ?? "leader"}）`);
  if (task.tokenBudget !== undefined) lines.push(`token：已用 ${task.tokensUsed} / 预算 ${task.tokenBudget}`);
  else if (task.tokensUsed > 0) lines.push(`token：已用 ${task.tokensUsed}`);
  if (task.lastError) lines.push(`最近错误：${task.lastError}`);
  if (task.result) lines.push(`结果：${task.result}`);
  if (task.evidence.length > 0) {
    lines.push(`证据：\n${task.evidence.map((e) => `  - [${e.kind}] ${e.ref}${e.note ? `（${e.note}）` : ""}`).join("\n")}`);
  }
  if (task.progress.length > 0) {
    lines.push(`进度：\n${task.progress.slice(-5).map((p) => `  - ${p.at} ${p.by}: ${p.note}`).join("\n")}`);
  }
  return lines.join("\n");
}

/** 把模型给的 evidence 数组规整成 TaskEvidence（允许字符串简写）。 */
function normalizeEvidence(raw: unknown, by: string): TaskEvidence[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskEvidence[] = [];
  for (const item of raw) {
    const now = new Date().toISOString();
    if (typeof item === "string" && item.trim()) {
      out.push({ kind: "note", ref: item.trim().slice(0, 2000), at: now, by });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as { kind?: unknown; ref?: unknown; note?: unknown };
    const ref = typeof obj.ref === "string" ? obj.ref.trim().slice(0, 2000) : "";
    if (!ref) continue;
    const kind = obj.kind === "file" || obj.kind === "command" || obj.kind === "url" ? obj.kind : "note";
    out.push({
      kind,
      ref,
      at: now,
      by,
      ...(typeof obj.note === "string" && obj.note.trim() ? { note: obj.note.trim().slice(0, 500) } : {}),
    });
  }
  return out;
}

export function createTaskTools(opts: TaskToolOptions): Tool[] {
  const { store, actor } = opts;
  const isLead = actor.kind === "lead";
  const tools: Tool[] = [];

  if (isLead) {
    tools.push({
      name: "task_create",
      description:
        "把一个**任务**写进团队任务板（派发由宿主派发器负责，不是你直接喊人）。" +
        "任务必须自包含：目标、输入、验收标准（至少 1 条可判定）、边界/写域。指定 assignee 或 role 让派发器找人。",
      risk: "read",
      isConcurrencySafe: () => false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "一句话，动作+对象（≤200 字）" },
          description: { type: "string", description: "自包含任务书：目标 / 输入（路径、命令、已有结论）/ 边界" },
          acceptance: {
            type: "array",
            items: { type: "string" },
            description: "验收标准：至少 1 条可判定（命令/文件/行号/URL 之类）",
          },
          assignee: { type: "string", description: "可选：指定员工（显示名或内部 id）。不填则按 role/tags 匹配" },
          role: { type: "string", description: "可选：岗位（research/dev/general/explore/plan/sales）" },
          tags: { type: "array", items: { type: "string" }, description: "可选：能力标签" },
          priority: { type: "integer", description: "0=P0 最高 … 3=最低（默认 1）" },
          dependencies: { type: "array", items: { type: "string" }, description: "可选：必须完成的上游任务 id" },
          write_scopes: { type: "array", items: { type: "string" }, description: "可选：允许改的文件/目录前缀；空=只读" },
          max_attempts: { type: "integer", description: "可选：最多派发几次（默认 3）" },
          verify: { type: "boolean", description: "可选：true = 员工 ack 后进入 review，必须你 task_verify 验收通过才算完成" },
          token_budget: { type: "integer", description: "可选：token 预算（超出会停止并通知你）" },
        },
        required: ["title", "description", "acceptance"],
      },
      async run(input) {
        const priority = Number(input.priority ?? 1);
        const created = store.create({
          title: String(input.title ?? ""),
          description: String(input.description ?? ""),
          acceptance: Array.isArray(input.acceptance) ? (input.acceptance as unknown[]).map((s) => String(s)) : [],
          ...(input.assignee ? { assignee: String(input.assignee) } : {}),
          ...(input.role ? { role: String(input.role) } : {}),
          ...(Array.isArray(input.tags) ? { tags: (input.tags as unknown[]).map((s) => String(s)) } : {}),
          ...(Number.isFinite(priority) ? { priority: Math.min(3, Math.max(0, priority)) as TeamTask["priority"] } : {}),
          ...(Array.isArray(input.dependencies) ? { dependencies: (input.dependencies as unknown[]).map((s) => String(s)) } : {}),
          ...(Array.isArray(input.write_scopes) ? { writeScopes: (input.write_scopes as unknown[]).map((s) => String(s)) } : {}),
          ...(input.max_attempts !== undefined ? { maxAttempts: Math.max(1, Number(input.max_attempts)) } : {}),
          ...(input.verify === true ? { verify: true } : {}),
          ...(input.token_budget !== undefined ? { tokenBudget: Number(input.token_budget) } : {}),
          createdBy: actor.id,
        });
        if (!created.ok) return { content: `创建失败（${created.code}）：${created.message}`, isError: true };
        opts.kick?.();
        return {
          content:
            `已写入任务板：${created.task.id}（revision ${created.task.revision}）\n` +
            `派发由宿主负责：员工空闲时会自动收到（指定 assignee=${created.task.assignee ?? "按角色匹配"}）。\n` +
            `用 task_list 看进度；不要自己重复做这个任务。`,
        };
      },
    });
  }

  tools.push({
    name: "task_list",
    description: isLead
      ? "查看团队任务板（默认只列未结束的）：状态/执行者/依赖/尝试次数。"
      : "查看派给你的任务（只看自己的）。可以看 pending/working/completed。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: { type: "string", description: "可选：只看某个状态（pending/working/completed/failed/dead…）" },
        include_done: { type: "boolean", description: "是否包含已完成/取消的任务（默认 false）" },
        limit: { type: "integer", description: "最多几条（默认 20）" },
      },
    },
    async run(input) {
      const status = input.status ? [String(input.status) as TaskStatus] : undefined;
      const includeDone = input.include_done === true;
      let rows = store.list({ ...(status ? { status } : {}) });
      if (!isLead) rows = rows.filter((t) => t.owner === actor.id || t.assignee === actor.id);
      if (!includeDone && !status) rows = rows.filter((t) => t.status !== "completed" && t.status !== "canceled");
      rows = rows.slice(0, Math.max(1, Math.min(50, Number(input.limit ?? 20))));
      if (rows.length === 0) return { content: "任务板没有符合条件的任务。" };
      return { content: rows.map((t) => (isLead ? brief(t) : `${STATUS_ICON[t.status]} ${t.id} · ${t.status} · ${t.title}`)).join("\n") };
    },
  });

  tools.push({
    name: "task_get",
    description: "看某个任务的完整详情（目标/验收/证据/进度/租约）。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { task_id: { type: "string", description: "任务 id（t_…）" } },
      required: ["task_id"],
    },
    async run(input) {
      const task = store.get(String(input.task_id ?? "").trim());
      if (!task) return { content: "没有这个任务。", isError: true };
      if (!isLead && task.owner !== actor.id && task.assignee !== actor.id) {
        return { content: "你只能看派给自己的任务。", isError: true };
      }
      return { content: detail(task) };
    },
  });

  if (isLead) {
    tools.push({
      name: "task_verify",
      description:
        "验收一个 review 状态的任务：带证据逐条核对验收标准。ok=true 才真正完成并解锁下游；" +
        "ok=false 退回重做（会记录不通过原因）。没有 review 状态的任务不能验。",
      risk: "read",
      isConcurrencySafe: () => false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task_id: { type: "string", description: "任务 id" },
          ok: { type: "boolean", description: "true=通过；false=退回重做" },
          note: { type: "string", description: "验收意见（不通过时写清缺什么）" },
        },
        required: ["task_id", "ok"],
      },
      async run(input) {
        const result = store.verify(
          String(input.task_id ?? ""),
          input.ok === true,
          actor.id,
          String(input.note ?? ""),
        );
        if (!result.ok) return { content: `验收失败（${result.code}）：${result.message}`, isError: true };
        if (result.task.status === "completed") {
          opts.notify?.(`[验收通过] ${result.task.title}（${result.task.id}）已完成，下游解锁。`);
          opts.kick?.();
          return { content: `验收通过：${result.task.id} → completed。` };
        }
        opts.notify?.(`[验收不通过] ${result.task.title}（${result.task.id}）：${String(input.note ?? "")}`);
        opts.kick?.();
        return { content: `已退回重做：${result.task.id} → pending。` };
      },
    });

    tools.push({
      name: "task_cancel",
      description: "取消一个还没结束的任务（已结束的不能取消）。",
      risk: "read",
      isConcurrencySafe: () => false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task_id: { type: "string", description: "任务 id" },
          reason: { type: "string", description: "取消原因（会写进 lastError）" },
        },
        required: ["task_id", "reason"],
      },
      async run(input) {
        const result = store.cancel(String(input.task_id ?? ""), actor.id, String(input.reason ?? ""));
        if (!result.ok) return { content: `取消失败（${result.code}）：${result.message}`, isError: true };
        opts.kick?.();
        return { content: `已取消 ${result.task.id}。` };
      },
    });
  }

  if (!isLead) {
    /**
     * 任务板的**结算纪律**。
     *
     * 这些工具以前没有 promptSection，只靠派发消息里一句话提醒。实测（三名员工的
     * 真实失败）：模型干完活、**不调 task_ack 就收轮**，宿主判"未交付"，3 次重派全死，
     * 但日志证明工作早就做完了。所以这条必须是系统提示词里的硬约束，而且要写明
     * "结束前检查"这个可执行的动作。
     */
    const settlement = (): string =>
      `关于任务板（task_*）——**结算纪律**：
- 你被派了任务后，这一轮**唯一合法的结束方式是**：调 task_ack（完成）或 task_fail（做不了）。
  **不要在没调用它们的情况下结束本轮**：宿主会判"未交付"，任务回池重派，你已经做的工作作废。
- 收尾前自查：这一轮派给我的 task_id 是什么？我调 ack/fail 了吗？没调就不要停。
- 即便只完成了一部分，也要 ack（summary 里写明完成到哪、剩下什么）——部分交付远好于"未交付"。
- 遇到无法推进的阻塞，立即 task_fail 并写清卡在哪；不要反复尝试同一件事。
- task_progress 只用于长任务中途留痕（帮宿主判断没卡住），**它不能代替 ack/fail**。`;
    for (const tool of tools) {
      if (tool.promptSection) continue;
      tool.promptSection = { order: SECTION_ORDERS.TOOL_TASK, render: settlement };
    }

    tools.push({
      name: "task_ack",
      description:
        "完成任务时调用（必须带派发消息里的 token 与 task_id）：把结果、证据写回任务板，任务进入 completed，" +
        "下游依赖会自动解锁。证据要可核对：文件路径:行号 / 命令 / URL。",
      risk: "read",
      isConcurrencySafe: () => false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task_id: { type: "string", description: "任务 id" },
          token: { type: "string", description: "派发消息里的 token" },
          summary: { type: "string", description: "一句话结论 + 关键证据位置" },
          evidence: {
            type: "array",
            description: "证据列表：{kind: file|command|url|note, ref, note?}",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                kind: { type: "string", description: "file | command | url | note" },
                ref: { type: "string", description: "路径:行号 / 命令 / URL / 一句话" },
                note: { type: "string", description: "可选说明" },
              },
              required: ["ref"],
            },
          },
        },
        required: ["task_id", "token", "summary"],
      },
      async run(input) {
        const taskId = String(input.task_id ?? "");
        const result = store.ack(
          taskId,
          String(input.token ?? ""),
          actor.id,
          String(input.summary ?? ""),
          normalizeEvidence(input.evidence, actor.id),
        );
        if (!result.ok) return { content: `完成失败（${result.code}）：${result.message}`, isError: true };
        opts.emit?.(result.task.status === "review" ? "task/review" : "task/completed", { task: result.task });
        if (result.task.status === "review") {
          opts.notify?.(`[待验收] ${result.task.title}（${taskId}）已交付，等你 task_verify：${result.task.result ?? ""}`);
          return { content: `已交付：${taskId}，进入 review（等 leader 验收，下游依赖暂不解锁）。` };
        }
        opts.notify?.(`[任务完成] ${result.task.title}（${taskId}）→ ${result.task.result ?? ""}`);
        opts.kick?.();
        return { content: `已标记完成：${taskId}。下游依赖会自动解锁。` };
      },
    });

    tools.push({
      name: "task_fail",
      description:
        "做不了/做不完时调用（带 token）：写清原因。retryable=true 会让宿主重新派发；false 直接进失败。",
      risk: "read",
      isConcurrencySafe: () => false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task_id: { type: "string" },
          token: { type: "string" },
          reason: { type: "string", description: "卡在哪、试过什么" },
          retryable: { type: "boolean", description: "是否值得重派（默认 true）" },
        },
        required: ["task_id", "token", "reason"],
      },
      async run(input) {
        const result = store.fail(
          String(input.task_id ?? ""),
          String(input.token ?? ""),
          actor.id,
          String(input.reason ?? ""),
          input.retryable !== false,
        );
        if (!result.ok) return { content: `失败上报被拒（${result.code}）：${result.message}`, isError: true };
        opts.notify?.(`[任务失败] ${result.task.title}（${result.task.id}）：${result.task.lastError ?? ""}（状态：${result.task.status}）`);
        opts.kick?.();
        return { content: `已记录失败（${result.task.status}）。` };
      },
    });

    tools.push({
      name: "task_progress",
      description: "长任务中途记一条进度（给 leader/用户看，也用于宿主判断有没有卡住）。",
      risk: "read",
      isConcurrencySafe: () => false,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task_id: { type: "string" },
          token: { type: "string" },
          note: { type: "string", description: "一句话进度" },
        },
        required: ["task_id", "token", "note"],
      },
      async run(input) {
        const result = store.progress(
          String(input.task_id ?? ""),
          String(input.token ?? ""),
          actor.id,
          String(input.note ?? ""),
        );
        if (!result.ok) return { content: `记录进度失败（${result.code}）：${result.message}`, isError: true };
        return { content: `已记录进度（${result.task.progress.length} 条）。` };
      },
    });
  }

  return tools;
}
