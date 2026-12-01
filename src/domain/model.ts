/** 模型契约。适配器实现 Llm；循环只认这个接口，换模型不改循环。 */

import type { Block, Message } from "./message.ts";
import type { Tool } from "./tool.ts";

export interface LlmRequest {
  model: string;
  maxTokens: number;
  temperature: number;
  /**
   * 没有 system 字段：系统提示词是历史里的 system 消息，
   * 由适配器提到请求顶层（对应 anthropic 的 system_prompt_update: in-history）。
   */
  messages: Message[];
  tools: Tool[];
  /** 中止信号：取消时适配器应尽快停止请求。 */
  signal?: AbortSignal;
}

export interface Usage {
  /**
   * **请求总规模** = 未缓存 + 缓存写 + 缓存读。
   *
   * 注意：provider 的 `input_tokens` 只是**未命中缓存的部分**。
   * 实测同一个 prompt 第二次调用只报 229，而真实是 229 + 1408(cache_read)。
   * 所以适配器必须把三者加起来，否则下游会把"上下文压力"低估一个数量级。
   */
  input: number;
  output: number;
  /** 命中缓存的 token 数（不额外计费，但仍占上下文窗口） */
  cacheRead?: number;
  /** 写入缓存的 token 数 */
  cacheWrite?: number;
}

export interface LlmResponse {
  blocks: Block[];
  usage: Usage;
  stopReason: string;
}

/** 不带工具的纯文本补全，压缩摘要用。 */
export interface TextCompleter {
  complete(opts: { model: string; system: string; messages: Message[]; maxTokens: number }): Promise<string>;
}

export interface Llm extends TextCompleter {
  /** 流式请求；onDelta 只负责展示，返回值才是权威结果。 */
  stream(req: LlmRequest, onDelta: (text: string) => void): Promise<LlmResponse>;
}
