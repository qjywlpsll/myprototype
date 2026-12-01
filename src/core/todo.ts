/**
 * todo（阶段 2 · 2.1）：会话级任务清单 —— **状态外置 + 整表替换 + 每步重投影**。
 *
 * ============================================================================
 * 一、官方怎么做（先读后写，两个事实）
 * ============================================================================
 *
 * DSH（`packages/todo/tool-todo`）：
 *   - 事件 `todo/write: { todos: [{ content, status }] }`，**只进日志**；
 *   - 每次调用**整表替换**，回放时 last-write-wins（后写覆盖先写）；
 *   - 列表属于**唯一调用它的 agent 会话**，非 agent 调用直接拒绝；
 *   - 校验：content 去空格后非空、不许重复；`allowParallelInProgress=false` 时最多一个 in_progress；
 *   - 结果只回计数：`Updated todo list: X pending, Y in progress, Z completed.`；
 *   - UI 靠 `todos` 投影（最新整表；首次写入前 null；**下一轮 turn/start 清空**，turn/end 保留）；
 *   - 没有回读工具、没有逐项编辑、没有 id —— "整表替换不需要稳定身份"。
 *
 * Claude Code（`tools/TodoWriteTool`）：同样是整表替换 + 三态；额外用提示词纪律约束
 * （超过 3 步才用、开始前标 in_progress、完成立刻标 completed、同一时刻只一个 in_progress）。
 *
 * ============================================================================
 * 二、我们和官方的一处故意不同：每步把清单**重投影**进上下文
 * ============================================================================
 *
 * 两家官方都**不**把 todo 每步注入上下文：模型靠自己的工具调用参数记着（保留到压缩为止），
 * 投影只给 UI。也就是说**压缩之后模型可能看不见清单**。
 *
 * 我们的目标是"抗压缩"（用户明确要的），所以多走一步：
 * 在运行时上下文（本项目的"易变事实"通道，见 runtime-context.ts）里，**每步从日志重算**并注入
 * 一份有上限的清单。好处：压缩掉旧工具调用也不影响；代价：每步多几十个 token（有上限）。
 * 这属于**有意的增强**，文档里标出来。
 *
 * 逐轮次语义照 DSH：`turn/start` 之后旧清单自动"过期"（投影为 null），避免上一轮的旧计划
 * 污染新任务；需要跨轮保留的是 goal（2.3），不是 todo。
 */

/** 一条清单项：刻意最小 —— 一句可执行的话 + 三态。整表替换，所以不需要 id。 */
export interface TodoItem {
  content: string;
  /** pending（没开始）| in_progress（正在做）| completed（做完了） */
  status: "pending" | "in_progress" | "completed";
}

export const TODO_STATUSES = ["pending", "in_progress", "completed"] as const;

export const STATUS_LABEL: Record<TodoItem["status"], string> = {
  pending: "待办",
  in_progress: "进行中",
  completed: "已完成",
};

/** 运行时上下文里最多显示多少条（防止清单本身把上下文吃满）。 */
export const MAX_PROJECTED_ITEMS = 12;
/** 投影文本的字符上限（含省略说明）。 */
export const MAX_PROJECTED_CHARS = 900;

export interface TodoCounts {
  pending: number;
  inProgress: number;
  completed: number;
}

export function countTodos(todos: readonly TodoItem[]): TodoCounts {
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  for (const todo of todos) {
    if (todo.status === "pending") pending++;
    else if (todo.status === "in_progress") inProgress++;
    else completed++;
  }
  return { pending, inProgress, completed };
}

/** 官方的结果措辞（模型见过的形状稳定，别乱改）。 */
export function formatUpdated(todos: readonly TodoItem[]): string {
  const c = countTodos(todos);
  return `Updated todo list: ${c.pending} pending, ${c.inProgress} in progress, ${c.completed} completed.`;
}

/**
 * 校验并规范化模型提交的清单（整表）。
 *
 * 为什么在工具层重复做 schema 能做的一部分：schema 只能保证"形状"，
 * 而"去空格后非空""不许重复""最多一个进行中"是**语义**约束 ——
 * 写进日志的快照必须和模型以为自己写的一致，否则日志会记录一个模型并不认可的状态。
 */
export function normalizeTodos(
  raw: ReadonlyArray<{ content: string; status: string }>,
  options: { allowParallelInProgress: boolean },
): TodoItem[] {
  const todos: TodoItem[] = [];
  const seen = new Set<string>();
  let active = 0;
  for (const [index, item] of raw.entries()) {
    const content = String(item.content ?? "").trim();
    if (content.length === 0) {
      throw new TodoValidationError(`todos[${index}].content must be a non-empty string`);
    }
    if (seen.has(content)) {
      throw new TodoValidationError(`todos[${index}].content duplicates ${JSON.stringify(content)}`);
    }
    seen.add(content);
    if (item.status === "in_progress") active++;
    todos.push({ content, status: item.status as TodoItem["status"] });
  }
  if (!options.allowParallelInProgress && active > 1) {
    throw new TodoValidationError(`at most one task may be in_progress (got ${active})`);
  }
  return todos;
}

/** 校验失败的稳定文案（工具层把它变成 INVALID_ARGS 形状的错误结果）。 */
export class TodoValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TodoValidationError";
  }
}

/**
 * 从事件日志折叠出"当前清单"。规则（对齐 DSH 投影）：
 *
 *   - 最近一次 `todo/write` → 它携带的整表；
 *   - 如果在那之后出现过 `turn/start` → null（旧计划过期）；
 *   - 从没写过 → null。
 *
 * 为什么只看"最后一条 todo/write + 之后的 turn/start"：日志是 append-only，
 * 折叠只需要 O(1) 状态；turn/start 是轮次边界，旧轮的计划不该影响新轮。
 */
export function readTodos(events: ReadonlyArray<{ type: string; data?: Record<string, unknown> }>): TodoItem[] | null {
  let result: TodoItem[] | null = null;
  for (const event of events) {
    if (event.type === "todo/write") {
      const todos = event.data?.todos;
      if (Array.isArray(todos)) result = todos.length > 0 ? (todos as TodoItem[]) : null;
    } else if (event.type === "turn/start") {
      result = null;
    }
  }
  return result;
}

/**
 * 运行时上下文里的清单投影（有上限）。
 *
 * 空清单/没写过 → null（不注入任何东西，别让空段落占 token）。
 * 只显示未完成项优先；已完成项折叠成一句统计 —— 模型需要的是"还剩什么"，不是流水账。
 */
export function projectTodos(todos: readonly TodoItem[] | null): string | null {
  if (!todos || todos.length === 0) return null;
  const counts = countTodos(todos);
  const remaining = todos.filter((todo) => todo.status !== "completed");
  const shown = remaining.slice(0, MAX_PROJECTED_ITEMS);
  const lines: string[] = [
    `当前任务清单（来自日志，最近一次 todo_write；共 ${todos.length} 项：` +
      `${counts.pending} 待办 / ${counts.inProgress} 进行中 / ${counts.completed} 已完成）`,
  ];
  for (const [index, todo] of shown.entries()) {
    lines.push(`${index + 1}. [${STATUS_LABEL[todo.status]}] ${todo.content}`);
  }
  if (remaining.length > shown.length) {
    lines.push(`…还有 ${remaining.length - shown.length} 项未显示（用 todo_write 更新整表）`);
  }
  if (remaining.length === 0) {
    lines.push("（所有项都已完成 —— 如果任务真的结束了，可以写入空清单清掉它）");
  }
  let text = lines.join("\n");
  if (text.length > MAX_PROJECTED_CHARS) {
    text = `${text.slice(0, MAX_PROJECTED_CHARS)}…（清单投影已截断）`;
  }
  return text;
}
