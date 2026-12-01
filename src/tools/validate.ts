/**
 * 工具入参校验（阶段 0 · 洞 0.1）。
 *
 * ## 为什么需要它
 *
 * 在这之前，`inputSchema` 只是**写给模型看**的文档，运行时没人验证。实测（见
 * `probe-schema.mjs`）的后果分四类，一类比一类贵：
 *
 *   1. **内部异常**：`read_file {path:123}` → `p.trim is not a function`。
 *      模型看到的是一句和"参数类型"毫无关系的话，只能瞎猜着重试。
 *   2. **静默错结果**：`read_file {offset:"abc"}` → 成功返回"显示 NaN-NaN"。
 *      模型拿着坏数据继续推理，比报错危险得多。
 *   3. **误导性错误**：`read_file {}` → "这是目录，请用 list_dir"。
 *      真正的原因是"缺了 path"，但模型会被引去改一个并不存在的问题。
 *   4. **真实副作用**：`write_file {path:"x"}`（缺 content）→ **真建了一个空文件**。
 *      错入参不该改变世界。
 *
 * ## 三条设计决定
 *
 * **一、校验器必须是 total 函数。** 任何输入（null、数组、嵌套垃圾、甚至畸形 schema）
 * 都只能返回 violations，不能 throw。理由很简单：如果校验器自己会崩，它就成了新的
 * 崩溃来源 —— 一个"用来防崩的组件"自己崩，比没有这个组件更糟。
 *
 * **二、不做隐式类型转换。** `"10"` 不是 `10`。宽容转换的问题不是"少报一个错"，
 * 而是**把错误推迟到看不出因果的地方**：`grep {pattern:123}` 会被 `String()` 转成
 * `"123"` 然后真的去搜文件内容，返回一堆似是而非的结果。
 *
 * **三、违规信息要带路径和实际值。** `"offset" must be an integer` 不够，
 * 要能写成 `参数 "offset" 应为 integer，实际收到 string（"abc"）`——
 * 模型据此一次就能改对，不需要再试一轮。
 *
 * ## 和官方的分歧
 *
 * 官方（`core/tools/src/schema.ts` 的 `defineTool` + `json-schema.ts` 的
 * `validateJsonSchemaValue`）把校验放在**工具定义**里；我们放在**注册表执行口**。
 * 差别只在"谁来保证"：它是"只能通过 defineTool 造工具"，我们是"只有它一个执行口"。
 * 效果一样 —— 工具实现永远看不到没校验过的入参。
 *
 * 但官方对**未知参数是放行的**（open object，schema 里没有 `additionalProperties:false`），
 * 我们选择严格。原因在上面：它的工具把参数都写成可选+默认值，放行只会变成静默默认值。
 */

import type { InputSchemaNode, JsonType } from "../domain/index.ts";

/** 一次最多列多少条违规。再多模型也读不完，还白烧 token。 */
const MAX_VIOLATIONS = 8;
/** 回显实际值时最多显示多少字符（防一串乱码把结果撑爆）。 */
const MAX_VALUE_CHARS = 60;

export interface InvalidArgs {
  /** 按 schema 遍历顺序给出的、带路径的违规描述。空数组 = 校验通过。 */
  violations: string[];
  /** 是否因为超出 `MAX_VIOLATIONS` 而被截断。 */
  truncated: boolean;
}

interface Sink {
  list: string[];
  truncated: boolean;
}

/**
 * 校验模型给的入参。
 *
 * 纯函数、不抛异常、不读外部状态 —— 所以它可以在任何地方被重复调用而没有代价。
 */
export function validateInput(schema: InputSchemaNode, input: unknown): InvalidArgs {
  const sink: Sink = { list: [], truncated: false };
  if (isRecord(schema)) checkNode(schema, input, "", sink);
  return { violations: sink.list, truncated: sink.truncated };
}

/** 把违规渲染成一段模型能直接读懂、并据此修正的结果文本。 */
export function formatInvalidArgs(toolName: string, result: InvalidArgs): string {
  const lines = result.violations.map((v) => `- ${v}`);
  if (result.truncated) lines.push(`- …（问题过多，只列出前 ${MAX_VIOLATIONS} 条）`);
  return (
    `工具 "${toolName}" 的入参校验未通过，本次调用**没有执行**（世界未被改变）：\n` +
    lines.join("\n") +
    `\n请修正这些参数后重新调用。`
  );
}

/** 校验器完全没见过的 schema 关键字不参与校验 —— 未知关键字应当是"没约束"，不是"报错"。 */
function checkNode(node: InputSchemaNode, value: unknown, path: string, sink: Sink): void {
  if (sink.truncated) return;

  // ── 0. oneOf：恰好满足一支（schema 层已禁止它和 type/其它约束同用）──
  if (Array.isArray(node.oneOf)) {
    checkOneOf(node.oneOf, value, path, sink);
    return;
  }

  const type = typeof node.type === "string" ? node.type : undefined;

  // ── 1. 类型：错了就到此为止。继续报 enum/子字段只会制造噪音 ──
  if (type !== undefined && !matchesType(type, value)) {
    push(sink, typeViolation(path, type, value));
    return;
  }

  // ── 2. 枚举白名单 ──
  if (Array.isArray(node.enum) && !node.enum.some((allowed) => allowed === value)) {
    push(sink, enumViolation(path, node.enum, value));
    return;
  }

  // ── 3. 向下走 ──
  if (type === "object" || (type === undefined && isRecord(value))) {
    if (!isRecord(value)) return;
    checkObject(node, value, path, sink);
    return;
  }
  if (type === "array" || (type === undefined && Array.isArray(value))) {
    if (!Array.isArray(value)) return;
    const items = node.items;
    if (!isRecord(items)) return;
    for (let i = 0; i < value.length; i++) {
      if (sink.truncated) return;
      checkNode(items, value[i], `${path}[${i}]`, sink);
    }
  }
}

function checkObject(node: InputSchemaNode, value: Record<string, unknown>, path: string, sink: Sink): void {
  const props = isRecord(node.properties) ? (node.properties as Record<string, InputSchemaNode>) : undefined;

  // 必填：missing 与显式 undefined 都算没给（JSON 里其实不存在 undefined，
  // 但绕过 JSON 直接调 registry 的调用方可能塞进来）
  if (Array.isArray(node.required)) {
    for (const key of node.required) {
      if (sink.truncated) return;
      if (value[key] === undefined) {
        const declared = props?.[key];
        const expect = isRecord(declared) && typeof declared.type === "string" ? `（应为 ${declared.type}）` : "";
        push(sink, `缺少必填参数 "${joinPath(path, key)}"${expect}`);
      }
    }
  }

  if (!props) return;

  // 未知参数：只有显式 additionalProperties:false 才检查（照 JSON Schema 语义）。
  // 这条的价值在"拼错的可选参数"——缺必填本来就会被抓，但 `pth` 拼错会静默回落到默认值。
  if (node.additionalProperties === false) {
    const known = Object.keys(props);
    for (const key of Object.keys(value)) {
      if (sink.truncated) return;
      if (Object.hasOwn(props, key)) continue;
      const allow = known.length > 0 ? `本工具可用参数：${known.join("、")}` : "本工具不接受任何参数";
      push(sink, `不认识参数 "${joinPath(path, key)}"；${allow}`);
    }
  }

  for (const [key, childSchema] of Object.entries(props)) {
    if (sink.truncated) return;
    // 可选参数没给就跳过（undefined 已在必填那里处理）
    if (value[key] === undefined) continue;
    if (!isRecord(childSchema)) continue;
    checkNode(childSchema, value[key], joinPath(path, key), sink);
  }
}

// ─────────────────────── oneOf ───────────────────────

/** 每条分支最多引用多长的失败原因，防止"全都不匹配"变成一屏噪音。 */
const MAX_BRANCH_REASON = 120;

/**
 * `oneOf`：**恰好**满足一支。
 *
 * 三种结果的报法不同，因为模型要做的事不同：
 * - 一支都不匹配 → 逐支告诉它"每种形式差在哪"，它就能挑一种补齐；
 * - 匹配多支 → 这是 schema 写得有歧义（不是模型的问题），也必须报出来，
 *   否则"精确命中一支"这条语义就名存实亡；
 * - 恰好一支 → 通过。
 */
function checkOneOf(branches: readonly InputSchemaNode[], value: unknown, path: string, sink: Sink): void {
  const label = path === "" ? "入参" : `参数 "${path}"`;
  const reasons: string[] = [];
  let matched = 0;

  for (const branch of branches) {
    const sub: Sink = { list: [], truncated: false };
    if (isRecord(branch)) checkNode(branch, value, path, sub);
    if (sub.list.length === 0) {
      matched++;
    } else {
      // 每支只留第一条：一支的后续违规大多是同一条原因的连锁反应
      const first = sub.list[0];
      reasons.push(first.length <= MAX_BRANCH_REASON ? first : `${first.slice(0, MAX_BRANCH_REASON)}…`);
    }
  }

  if (matched === 1) return;

  if (matched === 0) {
    const detail = reasons.map((r, i) => `形式${i + 1} → ${r}`).join("；");
    push(sink, `${label} 不符合任何允许的形式（要求恰好满足其中 1 种，共 ${branches.length} 种）：${detail}`);
    return;
  }
  push(sink, `${label} 同时符合 ${matched} 种形式，无法确定意图（要求恰好满足 1 种）`);
}

// ─────────────────────── 判定与渲染 ───────────────────────

function matchesType(type: JsonType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function typeViolation(path: string, expect: JsonType, actual: unknown): string {
  if (path === "") return `入参本身必须是 JSON 对象，实际收到 ${renderValue(actual)}`;
  return `参数 "${path}" 应为 ${expect}，实际收到 ${renderValue(actual)}`;
}

function enumViolation(
  path: string,
  allowed: readonly (string | number | boolean | null)[],
  actual: unknown,
): string {
  const target = path === "" ? "入参" : `参数 "${path}"`;
  return `${target} 只能取 ${allowed.map(renderLiteral).join(" / ")} 之一，实际收到 ${renderValue(actual)}`;
}

/** 渲染一个实际值：类型名 + 内容，内容截断。 */
function renderValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return `string（${clip(JSON.stringify(value))}）`;
  if (typeof value === "number") return `${Number.isInteger(value) ? "integer" : "number"}（${value}）`;
  if (typeof value === "boolean") return `boolean（${value}）`;
  if (Array.isArray(value)) return `array（${value.length} 项）`;
  if (typeof value === "object") return "object";
  return typeof value;
}

/** 渲染枚举候选值，把 `"a"` 和 `1` 区分开。 */
function renderLiteral(value: string | number | boolean | null): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function clip(text: string): string {
  return text.length <= MAX_VALUE_CHARS ? text : `${text.slice(0, MAX_VALUE_CHARS)}…`;
}

/** 根路径下不加点，嵌套用 `a.b`，数组用 `a[0].b`。 */
function joinPath(parent: string, key: string): string {
  if (parent === "") return key;
  return `${parent}.${key}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 推入一条违规；返回 false 表示已经满了，调用方应当停止遍历。 */
function push(sink: Sink, message: string): boolean {
  if (sink.list.length >= MAX_VIOLATIONS) {
    sink.truncated = true;
    return false;
  }
  sink.list.push(message);
  return true;
}
