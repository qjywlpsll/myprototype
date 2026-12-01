/**
 * 后台任务工具（1.4 补充）：`job_list` / `job_output` / `job_kill`。
 *
 * 为什么是三个小工具而不是一个带 `action` 的：模型对"动词"的调用比"名词 + 动作参数"
 * 更稳（0.4 的教训：入参越像函数签名，越不容易拼错）。三个工具都很小，schema 成本低。
 *
 * 与 `run_shell({run_in_background:true})` 的关系：那个负责**启动**，这三个负责**观察与结束**。
 * 输出是**增量**的（同一份内容不会发两次），所以要告诉模型"没新内容"和"还在跑"的区别。
 */

import { SECTION_ORDERS } from "../core/system-prompt.ts";
import type { JobRegistry } from "../adapters/jobs.ts";
import type { Tool, ToolOutcome } from "../domain/index.ts";

const STATUS_LABEL: Record<string, string> = {
  running: "运行中",
  done: "已完成",
  failed: "失败",
  killed: "已杀掉",
};

function summary(job: { status: string; exitCode?: number; id: string; command: string; label: string; kind: string; endedAt?: number; startedAt: number }): string {
  const elapsed = Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt);
  const code = job.exitCode !== undefined ? ` · 退出码 ${job.exitCode}` : "";
  return `${job.id} · [${job.kind}] ${STATUS_LABEL[job.status] ?? job.status}${code} · ${Math.round(elapsed / 100)}s · ${job.label}`;
}

/**
 * 后台任务完成通知（对齐 DSH：有归属的任务结束时主动告诉模型，而不是等它轮询）。
 * 只带"没读过的尾部输出"；正文太长就提示用 job_output 读。
 */
export function formatJobNotification(
  job: { id: string; label: string; kind: string; status: string; exitCode?: number },
  outputTail: string,
): string {
  const status = job.exitCode !== undefined ? `${job.status}（退出码 ${job.exitCode}）` : job.status;
  const tail = outputTail.trim();
  const inline = tail.length > 0 && tail.length <= 2_048;
  return (
    `后台任务 ${job.id}（${job.kind}: ${job.label}）已结束：${status}。` +
    (inline ? `\n输出尾部：\n${tail}` : "\n输出较多，用 job_output 读取。") +
    "\n（这是系统通知，不是用户发言；不需要为此单独回复。）"
  );
}

/** 生成后台任务三件套（同一个 registry 共享）。 */
export function createJobTools(jobs: JobRegistry): Tool[] {
  const jobList: Tool = {
    name: "job_list",
    description: "列出后台任务（还在跑的 + 已结束的）：id、状态、退出码、耗时、命令。",
    risk: "read",
    isConcurrencySafe: () => true,
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    async run(): Promise<ToolOutcome> {
      const all = jobs.list();
      if (all.length === 0) return { content: "现在没有任何后台任务。用 run_shell({run_in_background:true}) 启动一个。" };
      return { content: all.map((job) => `- ${summary(job)}`).join("\n") };
    },
  };

  const jobOutput: Tool = {
    name: "job_output",
    description:
      "读后台任务的**新增**输出（同一份内容不会重复给；from_start=true 从头读）。" +
      "任务还在跑也会返回当前已产生的内容，所以可以隔一会儿再读，不要用 sleep 轮询。",
    risk: "read",
    isConcurrencySafe: () => true,
    promptSection: {
      order: SECTION_ORDERS.TOOL_JOBS,
      render: () =>
        `关于后台任务（job_list / job_output / job_kill）：
- 长命令（跑测试、装依赖、起服务）用 run_shell 的 run_in_background:true 启动，**不要**在本轮里干等。
- 之后用 job_output 读**新增**输出：没新内容时会直说；别用 sleep 循环去等。
- 看整体状态用 job_list；确定不需要了就 job_kill（别把进程一直挂着）。
- 后台任务的日志在 sessions/shell-output/ 下，需要时可以 read_file 看全文。`,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "job id（job_list 里的那个）" },
        wait: { type: "boolean", description: "true = 等任务结束（或超时）再返回；默认立即返回当前新增输出" },
        timeout_ms: { type: "integer", description: "wait=true 的等待上限（毫秒，默认 30000）" },
        from_start: { type: "boolean", description: "true = 从头读（默认只读新增）" },
        max_chars: { type: "integer", description: "本次最多返回多少字符（默认 30000）" },
      },
      required: ["id"],
    },
    async run(input): Promise<ToolOutcome> {
      const id = String(input.id ?? "").trim();
      if (!id) return { content: "错误：id 不能为空（用 job_list 看有哪些）。", isError: true };
      try {
        let waitTimedOut = false;
        if (input.wait === true) {
          const waited = await jobs.waitOutput(id, {
            ...(input.timeout_ms !== undefined ? { timeoutMs: Number(input.timeout_ms) } : {}),
          });
          waitTimedOut = waited.timedOut;
        }
        const out = jobs.output(id, {
          ...(input.from_start === true ? { fromStart: true } : {}),
          ...(input.max_chars !== undefined ? { maxChars: Number(input.max_chars) } : {}),
        });
        const job = jobs.get(id);
        const head = job ? `[${summary(job)}]` : `[${id}]`;
        const body = out.text.trim();
        const notes: string[] = [];
        if (!body) notes.push(out.status === "running" ? "(暂无新输出，任务还在跑)" : "(没有更多输出)");
        if (input.wait === true) notes.push(waitTimedOut ? "[等待超时：任务还在跑，这是当前输出]" : "[任务已结束]");
        if (out.hasMore) notes.push("[还有未读内容，再调一次 job_output]");
        if (out.exitCode !== undefined && out.exitCode !== 0) notes.push(`[退出码 ${out.exitCode}：用 job_output 读完剩余输出再判断原因]`);
        return { content: [head, ...notes, body].filter(Boolean).join("\n") };
      } catch (err) {
        return { content: `错误：${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };

  const jobKill: Tool = {
    name: "job_kill",
    description: "结束一个还在跑的后台任务（杀进程树）。已经结束的任务会报错，不会静默成功。",
    risk: "exec",
    isConcurrencySafe: () => false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string", description: "job id" } },
      required: ["id"],
    },
    async run(input): Promise<ToolOutcome> {
      const id = String(input.id ?? "").trim();
      if (!id) return { content: "错误：id 不能为空（用 job_list 看有哪些）。", isError: true };
      try {
        const job = jobs.kill(id);
        return { content: `已杀掉 ${job.id}（${job.command.slice(0, 80)}）。最后输出用 job_output 读。` };
      } catch (err) {
        return { content: `错误：${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };

  return [jobList, jobOutput, jobKill];
}