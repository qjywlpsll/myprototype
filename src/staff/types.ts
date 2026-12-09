/**
 * 长期员工（staff）：主 agent 可以雇佣/销毁的"小弟"。
 *
 * 与一次性子代理的区别（这是两套东西，不要混）：
 *
 *   子代理（subagent）          员工（staff_*）
 *   一轮内用完即销毁            长期存在，跨轮/跨重启
 *   结果只回父级这一轮          独立会话 + 独立日志 + 独立记忆，用户可随时查看
 *   父级派一次跑一次            空闲零成本，收到消息才醒
 *   只有根能派                  员工自己也能开子代理
 *
 * 数据分两处：
 *   - 员工本体（身份/会话 id/状态）落在 Host 级 `sessions/staff/registry.json`（原子写）；
 *   - 员工的对话落在它自己的 `sessions/s_*.jsonl`（和其他会话同一套日志格式，可重放）。
 */

/** 员工状态：idle=空闲可接活；working=正在跑一轮；offline=进程里还没加载（重启后） */
export type EmployeeStatus = "idle" | "working" | "offline";

export interface Employee {
  /** 内部稳定 id（= slug，走路径/记忆/agent 名；ASCII 小写） */
  id: string;
  /** 显示名（可以中文，例如"小明"） */
  name: string;
  /** 角色档位（presets.ts 的 key：general/explore/plan/sales/dev） */
  role: string;
  /** 角色显示名（研究员/开发/…） */
  roleLabel: string;
  /** 独立会话 id（sessions/<sessionId>.jsonl） */
  sessionId: string;
  status: EmployeeStatus;
  /** 当前任务的一句话摘要（给 UI 看） */
  currentTask?: string;
  /** 当前正在执行的团队任务 id（派发器/任务板用） */
  currentTaskId?: string;
  /** 入职时 leader 给的说明/第一件事 */
  brief?: string;
  /**
   * 汇报对象（leader 会话 id）。
   * - 缺省 / "active"：跟随当前活动主会话（新开会话会自动跟过去）；
   * - 具体 session id：固定投递到该会话；不是当前会话时先持久排队，等该会话下一轮注入。
   * 只允许指向非员工会话（防止员工互相汇报成环）。
   */
  reportTo?: string;
  createdAt: string;
  lastActiveAt: string;
}

export interface StaffRegistry {
  version: 1;
  employees: Employee[];
}

export const EMPTY_REGISTRY: StaffRegistry = { version: 1, employees: [] };
