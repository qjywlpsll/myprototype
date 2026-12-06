/**
 * domain 层的公共出口。
 *
 * 只有类型，没有任何运行时值 —— 所以 domain 层零依赖、零副作用、可以被任何层安全引用。
 * 显式列出而不是 `export type *`，是为了让"这个项目里到底有哪些契约"一眼可见。
 */

export type { Block, Role, Message, ImageMeta, ImageMediaType } from "./message.ts";

export type {
  Risk,
  JsonType,
  InputSchema,
  InputSchemaNode,
  ToolContext,
  SandboxContext,
  SandboxMode,
  ToolOutcome,
  Tool,
  ToolHost,
  ToolRunner,
} from "./tool.ts";

export type { LlmRequest, Usage, LlmResponse, TextCompleter, Llm } from "./model.ts";

export type {
  PolicyAction,
  PolicyDecision,
  PolicyInput,
  Policy,
  ApprovalRequest,
  ApprovalDecision,
  ApprovalChannel,
  ApprovalScope,
  QuestionOption,
  QuestionItem,
  AnswerItem,
  QuestionRequest,
  QuestionOutcome,
  QuestionSettleResult,
  QuestionChannel,
} from "./safety.ts";

export type { SurfaceOp, SessionEvent, SessionMeta, AppendResult, SessionLike } from "./session.ts";

export type { StepEndReason, TurnEndReason, Emit, AgentKind } from "./loop.ts";
