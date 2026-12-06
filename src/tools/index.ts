/** 工具注册表 + 执行器。执行器的唯一硬规则：永不 throw，错误变成结果。 */

import type { Block, Tool, ToolContext, ToolHost, ToolOutcome, ToolRunner } from "../domain/index.ts";
import { editFileTool, globTool, grepTool, listDirTool, multiEditTool, readFileTool, writeFileTool } from "./fs.ts";
import { createShellTool, shellTool } from "./shell.ts";
import { createJobTools } from "./jobs.ts";
import { createSessionTools } from "./session.ts";
import { SESSIONS_DIR } from "../core/paths.ts";
import { createJobRegistry } from "../adapters/jobs.ts";
import { formatInvalidArgs, validateInput } from "./validate.ts";
import { assertSchema } from "./schema-check.ts";

export { ToolExecutor } from "./executor.ts";
export { validateInput, formatInvalidArgs } from "./validate.ts";
export { checkSchema, assertSchema, ToolSchemaError } from "./schema-check.ts";

export class ToolRegistry implements ToolHost {
  private readonly map = new Map<string, Tool>();

  /**
   * 注册一个工具。
   *
   * 除了重名，还在这里做 **schema 元校验**：装配期就抛，而不是等到模型调用时
   * 才发现"这条约束根本没在执行"。这是 0.1 的补丁 —— 入参受约束了，约束本身的
   * 合法性也得有人管（官方 `defineTool` 里 `assertSupportedJsonSchema` 是同一个形状）。
   */
  add(tool: Tool): this {
    if (this.map.has(tool.name)) throw new Error(`工具重名：${tool.name}`);
    assertSchema(tool.name, tool.inputSchema);
    this.map.set(tool.name, tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.map.get(name);
  }

  list(): Tool[] {
    return [...this.map.values()];
  }

  names(): string[] {
    return [...this.map.keys()];
  }

  get size(): number {
    return this.map.size;
  }

  /**
   * 只保留白名单里的工具。
   *
   * 这是"垂直子代理"的实现基础：Explore/Plan 这类角色拿到的不是全套工具，
   * 而是刻意收窄的面。工具越少，选择质量越高 —— 也不会让只读角色误以为自己能改文件。
   */
  keepOnly(names: readonly string[]): this {
    const allow = new Set(names);
    for (const key of [...this.map.keys()]) {
      if (!allow.has(key)) this.map.delete(key);
    }
    return this;
  }

  /**
   * 只校验、不执行。
   *
   * 循环在**策略检查点之前**调它：一个注定失败的调用不该弹审批，也不该被记成"被拒绝"。
   * 这里和 `execute()` 用的是同一份校验，所以不存在"两套规则"的风险。
   */
  validate(name: string, input: Record<string, unknown>): ToolOutcome | undefined {
    const tool = this.map.get(name);
    // 未知工具不在这里抢答 —— 让 execute() 报"不存在该工具"，那里才有可用工具列表
    if (!tool) return undefined;

    // 校验器是 total 函数，不会 throw；但注册表的承诺是"永不 throw"，所以仍然兜一层
    try {
      const invalid = validateInput(tool.inputSchema, input);
      if (invalid.violations.length === 0) return undefined;
      return { content: formatInvalidArgs(name, invalid), isError: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: `错误：工具 "${name}" 的 schema 无法校验入参 —— ${msg}`, isError: true };
    }
  }

  /**
   * 所有工具调用的**唯一执行口**。
   *
   * 顺序是刻意的：先验入参，再进 tool.run()。校验不过时：
   *
   * - 不调用 `run()` —— 坏入参不该改变世界（缺 content 也建文件那个坑就是死在这）；
   * - 返回 `isError` 结果而不是抛异常 —— 抛出去会被包成"工具执行抛出异常"，
   *   模型看不出哪一步错了；结构化结果它能直接读懂并自我修正。
   *
   * 这一层是"工具边界"，不是"循环层"：循环依旧不认识任何具体工具，
   * 也不关心参数长什么样。校验器对每个工具一视同仁，靠的是它自己声明的 schema。
   */
  async execute(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
    const tool = this.map.get(name);
    if (!tool) {
      return {
        content: `错误：不存在名为 "${name}" 的工具。可用：${this.names().join(", ")}`,
        isError: true,
      };
    }

    // 纵深防御：循环已经先验过一遍，但直接调 execute 的调用方（脚本/测试/未来的入口）不一定。
    // 校验是纯函数、重复调用零代价，所以这里再验一次。
    const invalid = this.validate(name, input);
    if (invalid) return invalid;

    try {
      const out = await tool.run(input, ctx);
      // images 必须透传：这一层是"工具 → 批次"的唯一出口，
      // 少带一个字段，read_file 的图片/浏览器截图就会在注册表这里悄悄消失。
      return {
        content: out.content ?? "",
        isError: out.isError === true,
        ...(out.images && out.images.length > 0 ? { images: out.images } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: `工具执行抛出异常：${msg}`, isError: true };
    }
  }
}

/** 串行执行器，保持模型给出的顺序。 */
export function createRunner(registry: ToolRegistry): ToolRunner {
  return {
    async execute(calls, ctx) {
      const out: Extract<Block, { type: "tool-result" }>[] = [];
      for (const call of calls) {
        const r = await registry.execute(call.name, call.input, { ...ctx, callId: call.id });
        out.push({
          type: "tool-result",
          toolCallId: call.id,
          content: r.content,
          ...(r.isError ? { isError: true } : {}),
          ...(r.images && r.images.length > 0 ? { images: r.images } : {}),
        });
      }
      return out;
    },
  };
}

export interface DefaultRegistryOptions {
  shell?: boolean;
  /** 默认 true（持久会话） */
  shellPersistent?: boolean;
  /** 是否给后台任务三件套（默认 true） */
  shellJobs?: boolean;
  /** 会话日志目录（默认 SESSIONS_DIR；测试可注入临时目录） */
  sessionsDir?: string;
  /** 后台任务结束回调（对齐 DSH 的完成通知；只有根 agent 会用到） */
  onJobFinish?: (job: { id: string; label: string; kind: string; status: string; exitCode?: number }, outputTail: string) => void;
  /** 启动时加载用户 profile（默认 none） */
  shellProfile?: "none" | "user";
  cwd?: string;
  /** 会话检索可见范围（长期员工只传自己的会话 id；不传=全部可见） */
  sessionIds?: readonly string[];
}

export function defaultRegistry(opts: DefaultRegistryOptions = {}): ToolRegistry {
  const reg = new ToolRegistry();
  reg.add(listDirTool).add(readFileTool).add(grepTool).add(globTool).add(writeFileTool).add(editFileTool).add(multiEditTool);
  if (opts.shell !== false) {
    const cwd = opts.cwd ?? process.cwd();
    // 后台任务：每个 agent 一份（子代理的命令不该混进父代理的任务表）
    const jobs = opts.shellJobs === false ? undefined : createJobRegistry({ cwd, ...(opts.onJobFinish ? { onFinish: opts.onJobFinish } : {}) });
    reg.add(
      opts.shellPersistent === false
        ? shellTool
        : createShellTool({
            cwd,
            ...(jobs ? { jobs } : {}),
            ...(opts.shellProfile ? { profile: opts.shellProfile } : {}),
          }),
    );
    if (jobs) for (const tool of createJobTools(jobs)) reg.add(tool);
  }
  // 历史会话检索：只读、无状态，CLI/Web 都可用；员工可通过 sessionIds 收窄到自己的会话
  for (const tool of createSessionTools({
    dir: opts.sessionsDir ?? SESSIONS_DIR,
    ...(opts.sessionIds ? { allowSessionIds: opts.sessionIds } : {}),
  })) {
    reg.add(tool);
  }
  return reg;
}
