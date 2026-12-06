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

/**
 * agent 的身份类别。**身份段与分工纪律按它分支，不再只看 depth。**
 *
 * - `lead`：主 agent，向用户负责，可以雇佣长期员工、可以派一次性子代理；
 * - `member`：长期员工（有自己的会话/日志/记忆），可以向 leader 汇报，也可以在自己的任务里开子代理；
 * - `subagent`：一次性子代理，结果只回上一级，用完即弃。
 *
 * 引入理由（2026-12-05）：members 也是 depth>0，如果只用 depth 判断，
 * 员工会被渲染成"你是子代理、不要询问父级、你的最后一条回复会被转交"——身份就错了。
 */
export type AgentKind = "lead" | "member" | "subagent";

