/**
 * 技能（1.2 的后一半）：**渐进披露**。
 *
 * ============================================================================
 * 上下文经济学第二课
 * ============================================================================
 *
 * 技能 = 一份"某个任务怎么做"的说明（步骤、命令、检查清单）。它的价值很高，
 * 但**只在用到的那一刻**才值钱。如果一开始就把十份全文塞进系统提示词：
 *
 *   - 白烧 token（模型可能一个都不用）；
 *   - 稀释注意力（无关步骤混在规则里）；
 *   - 而且改一份技能就要废掉整条 prompt cache（提示词是整段前缀）。
 *
 * 所以拆成两次：
 *
 *   系统提示词里只放**目录**：`- <name>：<description>`（每行几十 token）
 *   模型判断需要时调用 `skill({ name })` → 工具结果里给出全文
 *
 * 这就是"渐进披露"：**摘要负责让人选中，全文负责让人做成**。
 * 摘要写不好，模型选不中；摘要写得太细，就退化成全文。
 *
 * ============================================================================
 * 文件形状
 * ============================================================================
 *
 *   skills/repo-tour/SKILL.md     或     skills/repo-tour.md
 *
 *   ---
 *   name: repo-tour
 *   description: 一句话说清"什么时候该用它"（这是模型唯一的判断依据）
 *   ---
 *   正文（步骤 / 命令 / 检查清单）
 *
 * 没有 YAML 依赖：frontmatter 只认 `key: value` 单行（够用，也避免引入解析器）。
 */

import fs from "node:fs";
import path from "node:path";

/** 技能目录名（工作目录下）。 */
export const DEFAULT_SKILLS_DIR = "skills";
/** 单份技能正文上限（字符）：超了截断并说明。 */
export const SKILL_BODY_MAX_CHARS = 20_000;
/** 摘要上限：目录行要短，否则就不是"目录"了。 */
export const SKILL_DESCRIPTION_MAX_CHARS = 200;
/** 名字规则：小写字母数字与连字符。 */
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface Skill {
  name: string;
  description: string;
  /** 绝对路径 */
  path: string;
  /** 相对工作目录的展示路径 */
  display: string;
}

/** 加载正文的结果。**不在发现阶段缓存正文**：改了文件，下次加载就生效。 */
export interface SkillBody {
  body: string;
  truncated: boolean;
}

/** 按需读正文（发现只解析 frontmatter，正文留到加载时读）。 */
export function readSkillBody(skill: Skill, maxBodyChars: number = SKILL_BODY_MAX_CHARS): SkillBody {
  const raw = fs.readFileSync(skill.path, "utf8");
  const { body } = parseFrontmatter(raw);
  const trimmed = body.trim();
  if (trimmed.length <= maxBodyChars) return { body: trimmed, truncated: false };
  return {
    body: `${trimmed.slice(0, maxBodyChars)}\n\n（技能正文过长，已截断：原长 ${trimmed.length} 字符）`,
    truncated: true,
  };
}

export interface SkillProblem {
  path: string;
  reason: string;
}

export interface SkillSet {
  skills: Skill[];
  problems: SkillProblem[];
}

export interface SkillSetOptions {
  cwd: string;
  /** 目录名（默认 `skills`） */
  dir?: string;
  maxBodyChars?: number;
}

/** 极简 frontmatter：`---` 之间只认 `key: value`。 */
export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  if (!raw.startsWith("---")) return { meta: {}, body: raw };
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { meta: {}, body: raw };
  const head = raw.slice(3, end);
  const body = raw.slice(end + 4).replace(/^\r?\n/, "");
  const meta: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, "");
    if (value) meta[m[1].toLowerCase()] = value;
  }
  return { meta, body };
}

/** 扫目录：`<name>/SKILL.md` 与 `<name>.md` 都支持。 */
function candidates(root: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      out.push(path.join(root, entry.name, "SKILL.md"));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(path.join(root, entry.name));
    }
  }
  return out;
}

/**
 * 发现并校验技能。
 *
 * **坏的技能跳过并报告**（不静默吞）：一个写错 frontmatter 的技能如果悄悄消失，
 * 使用者只会觉得"模型怎么不用我的技能"。
 */
export function discoverSkills(opts: SkillSetOptions): SkillSet {
  const root = path.resolve(opts.cwd, opts.dir ?? DEFAULT_SKILLS_DIR);
  const maxBody = opts.maxBodyChars ?? SKILL_BODY_MAX_CHARS;
  const skills: Skill[] = [];
  const problems: SkillProblem[] = [];
  const seen = new Map<string, string>();

  for (const file of candidates(root)) {
    if (!fs.existsSync(file)) continue; // 目录里没有 SKILL.md
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      problems.push({ path: file, reason: `读不动：${err instanceof Error ? err.message : String(err)}` });
      continue;
    }
    const { meta, body } = parseFrontmatter(raw);
    const fallbackName = path.basename(path.dirname(file)) === path.basename(root)
      ? path.basename(file, ".md")
      : path.basename(path.dirname(file));
    const name = (meta.name ?? fallbackName).trim();
    const description = (meta.description ?? "").trim();

    const display = path.relative(path.resolve(opts.cwd), file).split(path.sep).join("/");
    if (!NAME_PATTERN.test(name)) {
      problems.push({ path: display, reason: `名字 "${name}" 不合法（只允许小写字母/数字/连字符）` });
      continue;
    }
    if (!description) {
      problems.push({ path: display, reason: "缺少 description（模型只靠它决定要不要加载）" });
      continue;
    }
    if (description.length > SKILL_DESCRIPTION_MAX_CHARS) {
      problems.push({ path: display, reason: `description 过长（${description.length} > ${SKILL_DESCRIPTION_MAX_CHARS}）` });
      continue;
    }
    const dup = seen.get(name);
    if (dup) {
      problems.push({ path: display, reason: `名字 "${name}" 与 ${dup} 重复（先发现的生效）` });
      continue;
    }
    seen.set(name, display);

    // 正文留到加载时读（目录只关心摘要）；这里只做一次"能不能读"的体检
    if (body.trim().length > maxBody) {
      problems.push({ path: display, reason: `正文过长（${body.trim().length} > ${maxBody}），加载时会被截断` });
    }
    skills.push({ name, description, path: file, display });
  }

  return { skills, problems };
}

/** 系统提示词里的**目录**（只有名字和摘要，不含正文）。 */
export function formatSkillsIndex(skills: readonly Skill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((s) => `- ${s.name}：${s.description}`);
  return (
    `可用技能（这里只有目录；需要某一份的具体步骤时，调用 skill 工具加载全文）：\n${lines.join("\n")}\n\n` +
    `什么时候用：任务和某条摘要对得上。不要为了"看看里面写了什么"去加载；已经加载过的不要再加载。`
  );
}
