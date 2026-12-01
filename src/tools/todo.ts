/**
 * `todo_write` 工具（阶段 2 · 2.1）。
 *
 * 形状照 DSH：**整表替换**、三态、只进日志、单一会话归属。
 * 我们只加了一点：写完 emit 一个 `todo/write` 事件给 UI（日志事件本身由 session.append 落盘）。
 */

import type { Session } from "../core/session.ts";
import { SECTION_ORDERS } from "../core/system-prompt.ts";
import {
  TodoValidationError,
  countTodos,
  formatUpdated,
  normalizeTodos,
} from "../core/todo.ts";
import type { Emit, Tool, ToolOutcome } from "../domain/index.ts";

export interface TodoToolOptions {
  /** 是否允许多个任务同时 in_progress（DSH 的部署策略；默认 false = 单一进行中） */
  allowParallelInProgress?: boolean;
  emit?: Emit;
}

export function createTodoTool(session: Session, options: TodoToolOptions = {}): Tool {
  const allowParallel = options.allowParallelInProgress ?? false;
  return {
    name: "todo_write",
    description:
      "记录/更新**整份任务清单**，用于多步工作规划与进度追踪（琐碎的一步任务不要用）。" +
      "开始动手前，先按具体步骤列出来。" +
      (allowParallel
        ? "有活没干完时，把正在做的项标成 in_progress（可以多个，如果确实并行）。"
        : "有活没干完时，**恰好保持一个** in_progress。") +
      "每完成一项就立刻标 completed。传的是**完整清单**（整体替换旧清单，少一项就是删掉一项）；传空数组表示清空。",
    risk: "read", // 只写会话日志，不改外部世界
    // 只 append 一条日志，天然无副作用，可以和兄弟调用并发
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.TOOL_TODO,
      render: () =>
        `关于任务清单（todo_write）：
- 任务超过 2~3 步、或用户给了多项要求时，**先列清单**：每条一句具体、可执行的话。
- 规则：开始做某项前把它标 in_progress${allowParallel ? "（确实并行时可以多个）" : "（同一时刻只保留一个）"}；做完立刻标 completed；发现新步骤就补进清单。
- 每次调用传**完整清单**（整体替换），不是增量；任务全部结束且不想再显示时，写空数组清空。
- 清单存在**会话日志**里，不占历史消息；每一步都会以"当前任务清单"重新注入你的上下文，所以压缩后也不会丢 —— 但**只信这份注入**，别凭记忆猜进度。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        todos: {
          type: "array",
          description: "完整任务清单（整体替换旧清单）：每项 { content, status }",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              content: { type: "string", description: "任务内容：一句简短的祈使句" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed"],
                description: "pending（没开始）| in_progress（正在做）| completed（做完了）",
              },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
    },
    async run(input): Promise<ToolOutcome> {
      const raw = input.todos;
      if (!Array.isArray(raw)) {
        return { content: "错误：todos 必须是数组（传完整清单；空数组表示清空）。", isError: true };
      }
      let todos;
      try {
        todos = normalizeTodos(raw as Array<{ content: string; status: string }>, {
          allowParallelInProgress: allowParallel,
        });
      } catch (err) {
        if (err instanceof TodoValidationError) {
          return { content: `错误：invalid arguments: ${err.message}`, isError: true };
        }
        throw err;
      }

      // 先落日志（真源），再 emit 给 UI —— 顺序不能反：UI 看到的东西必须在日志里有据。
      // 注意：不带 surfaceOp —— todo 是**日志状态**，不进 surface（和 DSH 的 todo/write 一致）。
      session.append("todo/write", { todos });
      const counts = countTodos(todos);
      options.emit?.("todo/write", { todos, counts });
      return { content: formatUpdated(todos) };
    },
  };
}
