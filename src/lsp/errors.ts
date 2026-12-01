/**
 * LSP 的错误码（1.5 A 轮补充）。
 *
 * 为什么要有码：模型看到"操作不支持"和"服务器崩了"应该做**不同的事**——
 * 前者换手段（grep/read），后者可以重试一次，配置错了则应该告诉用户。
 * 自然语言错误会被模型理解成"再试一次"，但重试一个不支持的操作用远不可能成功。
 *
 * 码表是 DSH 的 `LSP_*` 的一个子集：只保留我们真的会产生的。
 */

export type LspErrorCode =
  | "LSP_UNAVAILABLE" // 没有负责这个扩展名的服务器 / 没有配置任何服务器
  | "LSP_INVALID_PROVIDER" // 配置写错（缺 command / extensions）
  | "LSP_INVALID_ARGS" // 入参不对（坐标、路径）
  | "LSP_UNSUPPORTED_OPERATION" // 服务器没声明这个能力
  | "LSP_DOCUMENT_TOO_LARGE" // 文件超过 maxDocumentBytes
  | "LSP_TIMEOUT" // 请求/启动超时
  | "LSP_SERVER_ERROR" // 服务器回了 JSON-RPC error
  | "LSP_SPAWN_FAILED" // 起不来（命令不存在等）
  | "LSP_SERVER_EXITED" // 跑着跑着退出了

export class LspError extends Error {
  readonly code: LspErrorCode;
  /** 原始的 JSON-RPC 错误码（如果有） */
  readonly rpcCode?: number;
  constructor(code: LspErrorCode, message: string, rpcCode?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LspError";
    this.code = code;
    if (rpcCode !== undefined) this.rpcCode = rpcCode;
  }
}

/** 把错误翻成**可行动**的说明（说清"重试有没有意义"）。 */
export function explainLspError(code: LspErrorCode): string {
  switch (code) {
    case "LSP_UNAVAILABLE":
      return "没有语言服务器负责这种文件。不要重试；要么换用 grep/read，要么让用户配置 lspServers。";
    case "LSP_INVALID_PROVIDER":
      return "lspServers 配置有错。重试没有意义 —— 让用户检查配置。";
    case "LSP_INVALID_ARGS":
      return "入参不合法（比如坐标必须是 ≥1 的整数）。修正参数再调。";
    case "LSP_UNSUPPORTED_OPERATION":
      return "这个语言服务器不支持该操作。不要重试同一个操作；换用其它操作或 grep/read。";
    case "LSP_DOCUMENT_TOO_LARGE":
      return "文件太大，语言服务器拒绝打开。不要重试；改用 grep/read 局部查看。";
    case "LSP_TIMEOUT":
      return "服务器在预算内没答完（可能还在建索引）。可以稍后重试一次；不要连续重试。";
    case "LSP_SERVER_ERROR":
      return "服务器报错了（看错误原文）。先别重试；如果是 content-modified 之类的瞬时错误，工具已经自动重试过。";
    case "LSP_SPAWN_FAILED":
      return "服务器起不来（命令不存在或没有权限）。重试没有意义 —— 让用户检查 lspServers.command。";
    case "LSP_SERVER_EXITED":
      return "服务器中途退出了。下一次调用会自动重启；如果反复退出，让用户看服务器日志。";
  }
}
