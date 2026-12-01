/**
 * 项目规则注入（1.2 的前一半）：`AGENTS.md` 类文件。
 *
 * ============================================================================
 * 为什么规则要**全程**在上下文里，而技能只留一行
 * ============================================================================
 *
 * 规则是**无条件约束**（"这个仓库用 pnpm，不要用 npm"），模型不可能"先不知道、
 * 用到时再知道"——它得在动第一下手之前就知道。所以规则进**系统提示词**，
 * 和身份、工具说明一样是前缀的一部分。
 *
 * 技能不一样：它只在特定任务里用得上。十个技能全文可能上万字，
 * 但目录只需要十行。所以技能走**渐进披露**（见 core/skills.ts）。
 *
 * ============================================================================
 * 三条策略
 * ============================================================================
 *
 * 1. **向上发现、由外到内拼接**：`cwd` → 父目录 → … → 文件系统根，
 *    每层找 `AGENTS.md`（可配置）。外层是"通用约定"，内层是"本项目特例"，
 *    近的放后面 —— 模型读到的顺序和人读 README 一样，越往下越具体。
 * 2. **预算按"由内到外"给**：近的规则先占，剩下多少给外层；外层不够就截尾部，
 *    一点预算都没有才整份丢弃。理由是"这个子项目的特例"比"团队的通用规范"更可能改变行为。
 * 3. **按 mtime 缓存**：装配每步都跑（0.5 定下的），但读文件不能每步都读。
 *    内容变了下一装配就变 —— 改规则的体验是"存盘即生效"。
 */

import fs from "node:fs";
import path from "node:path";

/** 默认从工作目录向上找哪些文件名。 */
export const DEFAULT_INSTRUCTION_FILES = ["AGENTS.md"];
/** 规则总量上限（字符）：超过就丢最外层。 */
export const DEFAULT_INSTRUCTIONS_MAX_CHARS = 8000;

export interface InstructionSource {
  /** 绝对路径 */
  path: string;
  /** 相对工作目录的展示路径（`AGENTS.md` / `../AGENTS.md`） */
  display: string;
  chars: number;
  /** 因为总量超限被整份丢弃 */
  dropped?: boolean;
  /** 因为总量超限被截断到最后 N 个字符 */
  truncated?: boolean;
}

export interface LoadedInstructions {
  text: string;
  sources: InstructionSource[];
}

export interface InstructionsOptions {
  cwd: string;
  /** 文件名（默认 `["AGENTS.md"]`） */
  names?: readonly string[];
  maxChars?: number;
  /** 向上走到哪里为止（默认走到根） */
  stopAt?: string;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  text: string;
}

/**
 * 规则加载器：**每步装配都调用 `render()`，但只在 mtime/size 变化时重新读盘**。
 *
 * 不放进 `loadInstructions()` 的一次性结果里，是因为"改完规则立刻生效"这条体验
 * 只有把读盘留在装配路径上才能做到；而缓存让它不必每步都读。
 */
export class InstructionSet {
  private readonly opts: Required<Pick<InstructionsOptions, "names" | "maxChars">> & InstructionsOptions;
  private readonly cache = new Map<string, CacheEntry>();
  private last: LoadedInstructions = { text: "", sources: [] };

  constructor(opts: InstructionsOptions) {
    this.opts = {
      ...opts,
      names: opts.names && opts.names.length > 0 ? opts.names : DEFAULT_INSTRUCTION_FILES,
      maxChars: opts.maxChars && opts.maxChars > 0 ? opts.maxChars : DEFAULT_INSTRUCTIONS_MAX_CHARS,
    };
  }

  /** 当前生效的规则文本（空串 = 没有规则文件）。 */
  get text(): string {
    return this.last.text;
  }

  get sources(): readonly InstructionSource[] {
    return this.last.sources;
  }

  /** 重新扫描并返回最新内容；纯读，可每步调用。 */
  render(): string {
    const files = this.discover();
    // 由内到外给预算：近的先占，远的排队
    const ordered = [...files].reverse();
    const picked: Array<{ file: string; text: string; truncated: boolean }> = [];
    const dropped: string[] = [];
    let budget = this.opts.maxChars;

    for (const file of ordered) {
      const raw = this.read(file);
      if (raw === undefined) continue;
      if (budget <= 0) {
        dropped.push(file);
        continue;
      }
      if (raw.length <= budget) {
        picked.push({ file, text: raw, truncated: false });
        budget -= raw.length;
      } else {
        // 超预算的那一份保留**尾部**：紧挨着具体命令/约束的部分通常更靠后
        picked.push({ file, text: raw.slice(raw.length - budget), truncated: true });
        budget = 0;
      }
    }

    // 输出顺序回到"由外到内"
    picked.reverse();
    const sources: InstructionSource[] = picked.map((p) => ({
      path: p.file,
      display: this.display(p.file),
      chars: p.text.length,
      ...(p.truncated ? { truncated: true } : {}),
    }));
    for (const file of dropped.reverse()) {
      sources.push({ path: file, display: this.display(file), chars: 0, dropped: true });
    }

    let text = "";
    if (picked.length > 0) {
      const parts = picked.map((p) => {
        const display = this.display(p.file);
        const note = p.truncated ? "（这份规则太长，只保留了末尾部分）" : "";
        return `## 来自 ${display}${note}\n${p.text.trim()}`;
      });
      text =
        `以下是本项目的规则（来自项目里的 AGENTS.md，**无条件遵守**；和用户当面要求冲突时以用户为准）：\n\n` +
        parts.join("\n\n");
    }

    this.last = { text, sources };
    return text;
  }

  /** 从 cwd 往上找工作目录里的规则文件，返回**由外到内**（根 → cwd）。 */
  private discover(): string[] {
    const cwd = path.resolve(this.opts.cwd);
    const stop = this.opts.stopAt ? path.resolve(this.opts.stopAt) : undefined;
    const found: string[] = [];
    let dir = cwd;
    for (;;) {
      for (const name of this.opts.names) {
        const candidate = path.join(dir, name);
        if (this.isFile(candidate)) found.push(candidate);
      }
      if (stop && dir === stop) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return found.reverse(); // 由外到内
  }

  private isFile(p: string): boolean {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  }

  private read(file: string): string | undefined {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return undefined;
    }
    const hit = this.cache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.text;
    try {
      const text = fs.readFileSync(file, "utf8");
      this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text });
      return text;
    } catch {
      return undefined;
    }
  }

  private display(file: string): string {
    const rel = path.relative(path.resolve(this.opts.cwd), file);
    return rel === "" ? path.basename(file) : rel.split(path.sep).join("/");
  }
}
