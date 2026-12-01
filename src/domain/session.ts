/** 会话日志契约。日志是只追加的，surface 是它的一层指针视图。 */

export type SurfaceOp =
  /** 只追加：把本事件挂到 surface 尾部 */
  | { op: "append" }
  /** 区间替换：把 surface 上 [startSeq..endSeq] 摘掉，换成这一条 */
  | { op: "replace"; startSeq: number; endSeq: number; sourceEventSeqs: number[] };

export interface SessionEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
  surfaceOp?: SurfaceOp;
}

export interface SessionMeta {
  id: string;
  model: string;
  cwd: string;
  createdAt: string;
  /** 子代理会话才有：父会话 id 与委派深度 */
  parent?: string;
  depth?: number;
}

export interface AppendResult {
  event: SessionEvent;
  /** 本次替换遮蔽掉的节点 seq */
  shadowed: number[];
}

/** 唯一的写入口签名；实现见 core/session.ts。 */
export interface SessionLike {
  readonly id: string;
  readonly logLength: number;
  readonly nodeCount: number;
  append(type: string, data: Record<string, unknown>, surfaceOp?: SurfaceOp): AppendResult;
}
