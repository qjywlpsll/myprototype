/** 循环契约。 */

/** 一步的结局。null = 工具跑过了，还欠一次模型请求。 */
export type StepEndReason = { kind: "completed" } | { kind: "max-tokens" } | null;

export type TurnEndReason =
  | { kind: "completed" }
  | { kind: "max-tokens" }
  | { kind: "blocked" }
  | { kind: "aborted"; reason?: string }
  | { kind: "error"; message: string };

/**
 * 事件出口。循环自己不打印任何东西——谁消费事件，谁决定怎么展现。
 * 终端、Web、测试各自订阅同一份事件。
 */
export type Emit = (type: string, data: Record<string, unknown>) => void;
