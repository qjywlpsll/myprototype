/**
 * schedule 工具（阶段 2 · 2.4）。
 *
 * 对齐 DSH：host 拥有的任务，rrule = DTSTART + RRULE 两行，target 决定投递到哪。
 * 对齐 Claude：创建/列表/删除三件套（Claude 是 CronCreate/CronDelete/CronList）。
 *
 * 只有 Host（Web 服务）注册这些工具；CLI 一次性进程没有宿主循环，注册了也不会触发。
 */

import { SECTION_ORDERS } from "../core/system-prompt.ts";
import {
  ScheduleError,
  newScheduleId,
  nextOccurrence,
  parseRrule,
  type ScheduleStore,
  type ScheduleTask,
} from "../core/schedule.ts";
import type { Emit, Tool, ToolOutcome } from "../domain/index.ts";

export interface ScheduleToolsOptions {
  store: ScheduleStore;
  /** 到期投递（Host 调度循环调用；工具本身不触发） */
  deliver: (task: ScheduleTask) => void | Promise<void>;
  emit?: Emit;
  /** 测试注入"现在" */
  now?: () => Date;
}

const TARGETS = ["this_session", "new"] as const;

function view(task: ScheduleTask) {
  return {
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    rrule: task.rrule,
    target: task.target,
    active: task.active,
    nextAt: task.nextAt,
    firedCount: task.firedCount,
    ...(task.requireIdle ? { requireIdle: true, idleAfterMs: task.idleAfterMs ?? 30 * 60_000 } : {}),
    ...(task.sessionKey ? { sessionKey: task.sessionKey } : {}),
    ...(task.lastSessionId ? { lastSessionId: task.lastSessionId } : {}),
  };
}

export function createScheduleTools(options: ScheduleToolsOptions): Tool[] {
  const now = options.now ?? (() => new Date());
  const fail = (err: unknown): ToolOutcome => {
    if (err instanceof ScheduleError) return { content: `错误（${err.code}）：${err.message}`, isError: true };
    throw err;
  };

  const create: Tool = {
    name: "schedule_create",
    description:
      "创建一个 Host 级定时任务：每个触发时点把 prompt 作为普通消息投递到目标会话。" +
      "rrule 必须含两行：DTSTART:YYYYMMDDTHHMMSS[Z] 和 RRULE:FREQ=DAILY|WEEKLY;...（支持 INTERVAL/BYHOUR/BYMINUTE/COUNT/UNTIL）。" +
      "target: this_session（追加到用户最后一次人工使用的会话，不另建会话）/ new（另开一条会话；带 session_key 时固定复用该 key 的会话）。" +
      "只有 Web 宿主进程会真正触发（CLI 一次性运行不注册这些工具）。",
    risk: "write", // 改变 host 状态
    isConcurrencySafe: () => false,
    promptSection: {
      order: SECTION_ORDERS.TOOL_SCHEDULE,
      render: () =>
        `关于定时任务（schedule_*，仅 Web 宿主可用）：
- 用户说"每天/每周/过一会儿提醒我/巡检"时才用 schedule_create；一次性临时任务不要建定时任务。
- rrule 两行示例：\`DTSTART:20261129T220000Z\` + \`RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0\`；只支持 DAILY/WEEKLY（含 INTERVAL/COUNT/UNTIL），其它字段会被明确拒绝。
- 到期会把 prompt 作为**普通用户消息**投递到目标会话（不是邮件/推送）；任务持久化在宿主，重启后仍在。
- target 怎么选：
  - \`this_session\`（默认）：追加到**用户最后一次人工使用的会话**（发消息/切会话都会记到 sessions/last-active-session.json，宿主重启后也能找回）；没有可找回的会话才新开一轮。适合"空档自检/巡检"这类要写回用户对话的任务。
  - \`new\`：另开一条独立会话；配合 session_key 固定复用同一条（否则每次新开一条，侧栏会被刷满）。适合静默后台任务。
- require_idle=true 表示"用户不在才跑"：宿主看的是**跨进程**的最后人工活动（CLI 里发消息、Web 页面在场心跳都算），不是只算本进程；用户开着页面/另一个入口在干活时会跳过，且不推进 nextAt。
- session_key 只对 target=new 有意义；target=this_session 不需要它。
- 用前先问清楚：标题、要做什么、什么时候做、投递到哪；不要建"每天看一眼然后什么都不做"的空任务。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", description: "任务名（≤120 字符，动作+对象）" },
        prompt: { type: "string", description: "每个触发时点投递的完整指令" },
        rrule: { type: "string", description: "DTSTART 行 + RRULE 行（\\n 分隔）" },
        target: {
          type: "string",
          enum: [...TARGETS],
          description:
            "投递目标（默认 this_session）：this_session=追加到你最后使用的会话；new=另开一条会话（可用 session_key 固定复用）",
        },
        require_idle: {
          type: "boolean",
          description: "true = 只在用户离开（超过 idle_after_ms 没有人工输入）且没有任务在跑时才触发；否则跳过本次",
        },
        idle_after_ms: { type: "integer", description: "require_idle 的空闲阈值（毫秒，默认 1800000 = 30 分钟）" },
        session_key: {
          type: "string",
          description: "只对 target=new 有意义：同一个 key 固定复用同一条会话，不会每次新开（避免一天刷出几十条会话）",
        },
      },
      required: ["title", "prompt", "rrule"],
    },
    async run(input): Promise<ToolOutcome> {
      try {
        const title = String(input.title ?? "").trim();
        if (!title || title.length > 120) throw new ScheduleError("SCHEDULE_INVALID", "title 必须非空且 ≤120 字符");
        const prompt = String(input.prompt ?? "").trim();
        if (!prompt) throw new ScheduleError("SCHEDULE_INVALID", "prompt 不能为空");
        const rrule = String(input.rrule ?? "").trim();
        const parsed = parseRrule(rrule);
        const target = (input.target ?? "this_session") as ScheduleTask["target"];
        if (!TARGETS.includes(target)) throw new ScheduleError("SCHEDULE_INVALID", `target 只能是 ${TARGETS.join(" / ")}`);
        const at = now();
        const next = nextOccurrence(parsed, at);
        if (!next) throw new ScheduleError("SCHEDULE_EXHAUSTED", "这条规则没有未来触发时间（COUNT/UNTIL 已过期？）");
        const idleAfterMs = input.idle_after_ms !== undefined ? Number(input.idle_after_ms) : undefined;
        if (idleAfterMs !== undefined && (!Number.isInteger(idleAfterMs) || idleAfterMs < 60_000)) {
          throw new ScheduleError("SCHEDULE_INVALID", "idle_after_ms 必须是 >=60000 的整数");
        }
        const sessionKey = input.session_key ? String(input.session_key).trim() : undefined;
        if (sessionKey !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(sessionKey)) {
          throw new ScheduleError("SCHEDULE_INVALID", "session_key 只能含字母/数字/下划线/连字符，1-64 位");
        }
        const task: ScheduleTask = {
          id: newScheduleId(),
          title,
          prompt,
          rrule,
          target,
          active: true,
          nextAt: next.toISOString(),
          firedCount: 0,
          createdAt: at.toISOString(),
          updatedAt: at.toISOString(),
          ...(input.require_idle === true ? { requireIdle: true } : {}),
          ...(idleAfterMs !== undefined ? { idleAfterMs } : {}),
          ...(sessionKey ? { sessionKey } : {}),
        };
        options.store.add(task);
        options.emit?.("schedule/change", { action: "create", task: view(task) });
        return { content: JSON.stringify({ ok: true, task: view(task) }, null, 2) };
      } catch (err) {
        return fail(err);
      }
    },
  };

  const list: Tool = {
    name: "schedule_list",
    description: "列出 Host 上的定时任务（含其他会话创建的）；active=true 只看活动中的，false 只看暂停/结束的。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { active: { type: "boolean", description: "只看活动 / 只看非活动" } },
    },
    async run(input): Promise<ToolOutcome> {
      const tasks = options.store.list(input.active === undefined ? {} : { active: input.active === true });
      if (tasks.length === 0) return { content: "现在没有定时任务。" };
      return {
        content: JSON.stringify({
          tasks: tasks.map((task) => ({
            ...view(task),
            ...(task.lastFiredAt ? { lastFiredAt: task.lastFiredAt } : {}),
          })),
        }, null, 2),
      };
    },
  };

  const remove: Tool = {
    name: "schedule_delete",
    description: "删除一个定时任务（按 id）。删除后不会再触发；历史不会被自动清理。",
    risk: "write",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string", description: "任务 id（schedule_list 里的那个）" } },
      required: ["id"],
    },
    async run(input): Promise<ToolOutcome> {
      try {
        const id = String(input.id ?? "").trim();
        if (!id) throw new ScheduleError("SCHEDULE_INVALID", "id 不能为空");
        const task = options.store.remove(id);
        options.emit?.("schedule/change", { action: "delete", task: view(task) });
        return { content: `已删除定时任务 ${task.id}（${task.title}）` };
      } catch (err) {
        return fail(err);
      }
    },
  };

  return [create, list, remove];
}

/**
 * Host 调度循环的一步：触发所有到期任务并续算下一次。
 *
 * `idleForMs` 由宿主提供（"距最后一次人工活动过了多久"；宿主要把**跨进程**打点也算进去，
 * 见 core/human-activity.ts）。任务标了 requireIdle 时：
 * **只要用户不空闲就跳过本次**，并且**不推进 nextAt** —— 也就是说它会在这个时点
 * 一直等到用户离开才跑，而不是"错过就等下一个整点"。
 */
export async function tickSchedules(
  store: ScheduleStore,
  deliver: (task: ScheduleTask) => void | Promise<void>,
  options: {
    now?: () => Date;
    emit?: Emit;
    /** 距最后一次人工输入的毫秒数（宿主提供；不提供则无法判定空闲） */
    idleForMs?: () => number;
  } = {},
): Promise<ScheduleTask[]> {
  const now = options.now ?? (() => new Date());
  const at = now();
  const fired: ScheduleTask[] = [];
  for (const task of store.due(at)) {
    if (task.requireIdle) {
      const idle = options.idleForMs?.();
      const threshold = task.idleAfterMs ?? 30 * 60_000;
      if (idle === undefined) {
        // 宿主没提供空闲信息 → 无法判定，宁可跳过也不打断用户
        options.emit?.("schedule/skip", { id: task.id, title: task.title, reason: "宿主未提供空闲信息" });
        continue;
      }
      if (idle < threshold) {
        options.emit?.("schedule/skip", {
          id: task.id,
          title: task.title,
          reason: `用户 ${Math.round(idle / 60_000)} 分钟前还在操作（阈值 ${Math.round(threshold / 60_000)} 分钟）`,
        });
        continue;
      }
    }
    try {
      await deliver(task);
      const updated = store.markFired(task, at);
      fired.push(updated);
      options.emit?.("schedule/fire", { id: task.id, title: task.title, target: task.target, active: updated.active });
    } catch (err) {
      // 投递失败不能吞掉任务：保持原样，下一轮再试（并留下可见错误）
      options.emit?.("schedule/error", {
        id: task.id,
        title: task.title,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return fired;
}
