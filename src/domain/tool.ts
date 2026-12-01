/** 工具契约。循环只依赖 ToolHost 与 ToolRunner 两个接口，不认识任何具体工具。 */

import type { Block, ImageMeta } from "./message.ts";

/** 工具对系统的副作用等级，策略层据此决定放行/拒绝/询问。 */
export type Risk = "read" | "write" | "exec" | "net";

/** 沙箱模式（domain 层词汇；策略/实现在 core）。 */
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface SandboxContext {
  /** 本次调用生效的沙箱模式 */
  mode: SandboxMode;
  /** 工作区根 */
  workspaceRoot: string;
  /** 额外可写目录 */
  additionalWritableRoots: readonly string[];
  /** shell 是否必须沙箱（false = 部署显式选择非沙箱 shell） */
  shellSandbox: boolean;
  /** 申请一次升权（走审批；只对本次调用生效）。批准返回 true。 */
  requestEscalation(target: SandboxMode, justification: string): Promise<boolean>;
}

export interface ToolContext {
  cwd: string;
  sessionId: string;
  /** 沙箱上下文（装配层注入；没有则视为不沙箱） */
  sandbox?: SandboxContext;
  /**
   * 本次调用的 id（模型给的 tool_use id）。
   *
   * 为什么工具需要知道自己的身份：有些能力必须能把"日志里的那次调用"和"外面的某个状态"
   * 对上号 —— 比如 `ask_user` 的问答要落成可派生的状态（投影按 callId 折叠），
   * 迟到的回答也要靠它回到正确的那次调用上。
   */
  callId?: string;
  signal?: AbortSignal;
}

export interface ToolOutcome {
  content: string;
  isError?: boolean;
  /**
   * 工具返回的图片（read_file 读图片、浏览器截图…）。
   * 只放元数据；字节进附件存储，发请求时才投影成 base64。
   */
  images?: ImageMeta[];
}

export type JsonType = "object" | "array" | "string" | "integer" | "number" | "boolean" | "null";

/**
 * 工具入参 schema 支持的**关键字子集**。
 *
 * 故意只留这几个：每个关键字都必须同时被三处理解 —— 发给模型的 wire schema、
 * 我们的校验器、以及写工具的人。多一个关键字就多一处会互相矛盾的地方。
 *
 * `additionalProperties` 的语义照 JSON Schema：**不写 = 放行未知参数**。
 * 但"放行"在工具里会变成"静默走默认值"（模型把 path 拼错成 pth，工具照旧跑 cwd），
 * 所以本项目里的工具都显式写 false —— 见 src/tools/validate.ts 的说明。
 */
export interface InputSchemaNode {
  type?: JsonType;
  description?: string;
  /**
   * "恰好满足其中一支"的联合（JSON Schema 的 `oneOf`）。
   *
   * 用法受官方子集约束（见 `schema-check.ts`）：
   * - 至少 2 个分支；
   * - **不能和 `type` 同用**，也不能和 `properties/required/additionalProperties/items/enum` 同用；
   * - 只能出现在**嵌套节点**上 —— 工具的根节点必须是 `type: "object"`。
   *
   * 最后一条不是我们的限制：官方 `assertObjectJsonSchema` 同样要求 object 根，
   * 所以"根级的二选一"（比如「seq 或 content 给一个」）两边都表达不了。
   */
  oneOf?: readonly InputSchemaNode[];
  /** 枚举白名单，按 `===` 比较。 */
  enum?: readonly (string | number | boolean | null)[];
  /** 数组元素 schema。 */
  items?: InputSchemaNode;
  properties?: Record<string, InputSchemaNode>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

/** 工具入参的根节点必须是 object。 */
export interface InputSchema extends InputSchemaNode {
  type: "object";
}

/**
 * 工具自带的系统提示词段位。
 *
 * 存在的意义：**加一个工具 = 系统提示词自动多一段说明**，不需要改任何提示词文件。
 * 段位化的验收标准就是这条（加工具忘了写说明 → 提示词和工具集脱节 → 模型不知道怎么用）。
 */
export interface ToolPromptSection {
  /** 排序号（小在前；同号按 `tool:<name>` 字典序，保证确定性） */
  order: number;
  /** 渲染这一段；返回空串表示这次不参与 */
  render(): string;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: InputSchema;
  risk: Risk;
  /** 该工具自己处理沙箱边界（fs/shell）；false/未设时由 loop 的粗粒度检查兜底 */
  sandboxAware?: boolean;
  /** 这个工具自己的系统提示词段位（可选）。 */
  promptSection?: ToolPromptSection;
  /** 实现里不允许 throw；出错请返回 { isError: true }。 */
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
  /**
   * 是否可与同一批次里的兄弟调用并发。
   *
   * 默认**独占**：只有显式返回 true 才并发。抛异常或返回任何非 true 的值，一律独占。
   * 这个"默认不安全"的选择是有意的 —— 并发 bug 比慢更贵。
   */
  isConcurrencySafe?(input: Record<string, unknown>): boolean;
}

/** 循环与执行器看到的工具集合（宽接口，注册表实现它）。 */
export interface ToolHost {
  get(name: string): Tool | undefined;
  list(): Tool[];
  names(): string[];
  /**
   * **只校验、不执行**。合法时返回 undefined；不合法时返回可以直接给模型看的结果。
   *
   * 为什么放在宽接口上：循环要在**策略检查点之前**拦坏入参（否则一个注定失败的调用
   * 会先弹审批、被拒后模型看到的是「用户拒绝」而不是真正的参数错误）。
   * 而"合法吗"这个判断属于工具边界，不属于循环 —— 循环依旧不认识任何具体工具，
   * 只多了一个"这个入参你收不收"的问法。
   */
  validate(name: string, input: Record<string, unknown>): ToolOutcome | undefined;
  /** 执行单个调用；实现必须保证永不 throw，错误变成 ToolOutcome。 */
  execute(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
}

export interface ToolRunner {
  execute(
    calls: Extract<Block, { type: "tool-call" }>[],
    ctx: ToolContext,
  ): Promise<Extract<Block, { type: "tool-result" }>[]>;
}
