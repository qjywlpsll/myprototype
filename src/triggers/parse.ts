/**
 * 触发负载 → 任务书（**便宜规则，不调模型**）。
 *
 * 为什么不用 LLM 解析：2026 的主动 agent 研究（arXiv 2605.30152）与 Copilot 的计费口径都表明，
 * "值不值得处理"的判断要放在便宜的门上；只有确定要处理时才花模型钱。
 * 所以这里只认两种格式，解析失败就 ignored + 原因，等你（或以后的 B 阶段 leader）决定。
 *
 * 支持：
 *   1. JSON：{ title, description, acceptance: string[], assignee?, role?, ... }
 *   2. Markdown：
 *        # 标题
 *        ## 目标
 *        ...
 *        ## 验收标准
 *        - ...
 *        ## 执行者   （可选）
 *        小明
 *        ## 写域     （可选）
 *        - src/foo
 *        ## 验收方式 （可选，写 "leader" 表示需要 leader task_verify）
 */

export interface ParsedTaskSpec {
  title: string;
  description: string;
  acceptance: string[];
  assignee?: string;
  role?: string;
  tags?: string[];
  priority?: 0 | 1 | 2 | 3;
  writeScopes?: string[];
  verify?: boolean;
  tokenBudget?: number;
  maxAttempts?: number;
}

export interface ParseResult {
  spec?: ParsedTaskSpec;
  error?: string;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, "").trim())
      .filter(Boolean);
  }
  return [];
}

function asPriority(value: unknown): 0 | 1 | 2 | 3 | undefined {
  if (typeof value === "number" && value >= 0 && value <= 3) return Math.trunc(value) as 0 | 1 | 2 | 3;
  const text = String(value ?? "").trim().toUpperCase();
  if (/^P?[0-3]$/.test(text)) return Number(text.replace("P", "")) as 0 | 1 | 2 | 3;
  return undefined;
}

function normalize(spec: Partial<ParsedTaskSpec>): ParseResult {
  const title = asString(spec.title);
  const description = asString(spec.description);
  const acceptance = asStringArray(spec.acceptance);
  if (!title) return { error: "缺少标题（title）" };
  if (!description) return { error: "缺少目标/描述（description）" };
  if (acceptance.length === 0) return { error: "缺少验收标准（acceptance，至少 1 条可判定标准）" };
  return {
    spec: {
      title: title.slice(0, 200),
      description,
      acceptance,
      ...(asString(spec.assignee) ? { assignee: asString(spec.assignee) } : {}),
      ...(asString(spec.role) ? { role: asString(spec.role) } : {}),
      ...(asStringArray(spec.tags).length > 0 ? { tags: asStringArray(spec.tags) } : {}),
      ...(asPriority(spec.priority) !== undefined ? { priority: asPriority(spec.priority) } : {}),
      ...(asStringArray(spec.writeScopes).length > 0 ? { writeScopes: asStringArray(spec.writeScopes) } : {}),
      ...(spec.verify === true ? { verify: true } : {}),
      ...(Number.isFinite(Number(spec.tokenBudget)) && Number(spec.tokenBudget) > 0
        ? { tokenBudget: Math.trunc(Number(spec.tokenBudget)) }
        : {}),
      ...(Number.isFinite(Number(spec.maxAttempts)) && Number(spec.maxAttempts) > 0
        ? { maxAttempts: Math.trunc(Number(spec.maxAttempts)) }
        : {}),
    },
  };
}

/** 对象直传（webhook JSON / 定时器 spec）时按 camelCase 或 snake_case 取值。 */
function fromObject(obj: Record<string, unknown>): ParseResult {
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) if (obj[key] !== undefined) return obj[key];
    return undefined;
  };
  return normalize({
    title: pick("title"),
    description: pick("description", "goal", "body", "prompt"),
    acceptance: pick("acceptance", "acceptance_criteria", "criteria"),
    assignee: pick("assignee", "employee", "staff"),
    role: pick("role"),
    tags: pick("tags"),
    priority: pick("priority"),
    writeScopes: pick("writeScopes", "write_scopes", "scopes"),
    verify: pick("verify"),
    tokenBudget: pick("tokenBudget", "token_budget"),
    maxAttempts: pick("maxAttempts", "max_attempts"),
  });
}

const SECTION_ALIASES: Record<string, string> = {
  标题: "title",
  题目: "title",
  目标: "description",
  描述: "description",
  任务说明: "description",
  背景: "description",
  验收标准: "acceptance",
  验收: "acceptance",
  执行者: "assignee",
  员工: "assignee",
  指派: "assignee",
  角色: "role",
  标签: "tags",
  写域: "writeScopes",
  允许修改: "writeScopes",
  优先级: "priority",
  验收方式: "verify",
  预算: "tokenBudget",
  token预算: "tokenBudget",
  最大尝试: "maxAttempts",
};

function sectionKey(heading: string): string | undefined {
  const clean = heading.replace(/\s+/g, "").toLowerCase();
  for (const [alias, key] of Object.entries(SECTION_ALIASES)) {
    if (clean === alias.toLowerCase()) return key;
  }
  return undefined;
}

/** Markdown 任务书解析。 */
export function parseTaskMarkdown(text: string): ParseResult {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let title = "";
  let descriptionLines: string[] = [];
  const sections = new Map<string, string[]>();
  let current: string | undefined;
  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line);
    if (h1 && !title) {
      title = h1[1]!;
      continue;
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      current = sectionKey(h2[1]!);
      if (current && !sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current) sections.get(current)!.push(line);
    else descriptionLines.push(line);
  }
  const joined = (key: string): string => (sections.get(key) ?? []).join("\n").trim();
  // 没有"目标"段时，用标题之后的正文兜底
  const description = joined("description") || descriptionLines.join("\n").trim();
  const verifyText = joined("verify").toLowerCase();
  return normalize({
    title: joined("title") || title,
    description,
    acceptance: joined("acceptance"),
    assignee: joined("assignee"),
    role: joined("role"),
    tags: joined("tags"),
    writeScopes: joined("writeScopes"),
    priority: joined("priority"),
    verify: /leader|验收|verify/.test(verifyText) || undefined,
    tokenBudget: /(\d+)/.exec(joined("tokenBudget"))?.[1],
    maxAttempts: /(\d+)/.exec(joined("maxAttempts"))?.[1],
  });
}

/** 统一入口：JSON 对象 / JSON 文本 / Markdown 文本。 */
export function parseTaskSpec(payload: unknown): ParseResult {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    // webhook 允许 { task: {...} } 包一层
    if (obj.task && typeof obj.task === "object" && !Array.isArray(obj.task)) {
      return fromObject(obj.task as Record<string, unknown>);
    }
    return fromObject(obj);
  }
  const text = typeof payload === "string" ? payload.trim() : "";
  if (!text) return { error: "触发负载为空" };
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      return parseTaskSpec(parsed);
    } catch {
      return { error: "负载看起来是 JSON，但解析失败" };
    }
  }
  if (/^#\s+/m.test(text)) return parseTaskMarkdown(text);
  return { error: "无法识别的任务书格式：请用 JSON 或带 `# 标题` / `## 验收标准` 的 Markdown" };
}
