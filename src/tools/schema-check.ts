/**
 * 工具 schema 的**元校验**（0.1 的补丁一）。
 *
 * ## 为什么要有这一层
 *
 * 0.1 让"模型给的入参"受约束了，但 **schema 自己仍然是没人管的**。
 * 这个项目没有 `npm run typecheck`（Node strip-only），所以下面这种事不会有人发现：
 *
 * ```ts
 * inputSchema: {
 *   type: "object",
 *   additionalProperties: false,
 *   properties: { path: { type: "string" } },
 *   requierd: ["path"],        // ← 拼错了
 * }
 * ```
 *
 * `validate.ts` 遇到不认识的关键字会跳过，于是"必填"**静默失效**：模型不传 path 也能过，
 * 然后在工具实现里炸成"文件不存在 —— cwd"。**没有报错，只有行为不对** ——
 * 和 0.1 要根治的是同一种病，只是病灶搬到了 schema 自己身上。
 *
 * ## 官方的做法：不执行就别接受
 *
 * `core/tools/src/json-schema.ts` 的注释原话是：
 *
 *   > Unsupported or misplaced keywords **reject** rather than being accepted
 *   > without enforcement.
 *
 * 它还有一层 `assertSupportedJsonSchema`，在 `defineTool` 里**装配期就抛** `JsonSchemaError`
 * （code `UNSUPPORTED_SCHEMA`）。我们照这个形状做，只是把挂载点放在 `ToolRegistry.add()`
 * —— 这里等价于它的"只能通过 defineTool 造工具"。
 *
 * ## 两条比官方更严的规则（都是这个项目栽过的跟头）
 *
 * 1. **object 节点必须显式写 `additionalProperties`**。官方在作者 DSL 层也是这么要求的
 *    （`ObjectValueSchemaSpec.additionalProperties: boolean` 是必填字段，注释写着
 *    "openness is mandatory so a nested or output object never acquires an accidental
 *    JSON Schema default"）。原先我们是"记得写"，漏一个就默默变宽容 —— 现在让类型之外
 *    还有一道运行期强制。
 * 2. **放错位置的关键字直接拒绝**（`properties` 出现在非 object 节点上、`items` 出现在
 *    非 array 节点上）。否则 `validate.ts` 里那些"type 缺省时靠猜"的分支会变成
 *    第二套语义，两边迟早对不上。
 *
 * ## 顺带做的一件事：拼错时告诉你该写什么
 *
 * 未知关键字会算编辑距离，给出"你是不是想写 `required`"。这条比报错本身值钱 ——
 * 因为人看到 `不认识的关键字 "requierd"` 的第一反应是"我明明写了 required"。
 */

import type { JsonType } from "../domain/index.ts";

/** 我们真正执行的约束关键字。**这个表就是能力边界，加一个关键字要同时改 validate.ts。** */
const CONSTRAINT_KEYWORDS = [
  "type",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "enum",
  "items",
];
/**
 * 不能与 `oneOf` 同用的关键字（照官方 `ONE_OF_SIBLING_KEYWORDS`）。
 * `type` 单独判 —— 官方的话是 "cannot declare both type and oneOf"。
 */
const ONE_OF_SIBLING_KEYWORDS = ["properties", "required", "additionalProperties", "items", "enum"] as const;
/** 不参与校验、只给模型看的注解。 */
const ANNOTATION_KEYWORDS = ["description"];
/** 全部的合法 type（JSON 一共就这 7 种）。 */
const TYPES: readonly JsonType[] = ["object", "array", "string", "integer", "number", "boolean", "null"];
const SCALAR_TYPES = new Set<string>(["string", "integer", "number", "boolean", "null"]);

/** JSON Schema 里有、但我们**不支持**的关键字：明确拒绝并给出替代方案，而不是默默忽略。 */
const UNSUPPORTED: Record<string, string> = {
  anyOf: "同 oneOf，本项目只实现「恰好满足一支」的联合",
  allOf: "本项目未实现组合校验",
  const: "用只含一个值的 enum 代替",
  $ref: "本项目不支持引用，请直接内联",
  nullable: "本项目不支持可空类型；请用 optional 或在工具实现里判断",
  minimum: "数值范围请在工具实现里校验（当前不支持数值约束）",
  maximum: "同 minimum",
  pattern: "字符串模式请在工具实现里校验（当前不支持 pattern）",
  format: "同 pattern",
  minItems: "数组长度请在工具实现里校验",
  maxItems: "同 minItems",
  uniqueItems: "同 minItems",
  title: "只需要 description（title 不参与校验，也没有被发送给模型）",
  default: "默认值请在工具实现里表达（当前不支持 default 注解）",
  examples: "同 default",
};

export class ToolSchemaError extends Error {
  /** 全部问题，而不是只报第一个 —— 一次改完比改一轮跑一轮便宜。 */
  readonly issues: string[];
  readonly toolName: string;

  constructor(toolName: string, issues: string[]) {
    super(`工具 "${toolName}" 的 inputSchema 不合法：\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ToolSchemaError";
    this.issues = issues;
    this.toolName = toolName;
  }
}

/**
 * 检查一份工具入参 schema 是否合法。
 *
 * **纯函数、total**：任何输入都只会返回问题清单，不会 throw（checker 自己崩掉就又回到老问题了）。
 *
 * @returns 路径限定的问题清单；空数组 = 合法。
 */
export function checkSchema(schema: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(schema)) {
    return ["inputSchema 必须是对象"];
  }
  if (schema.type !== "object") {
    const hint = Object.hasOwn(schema, "oneOf")
      ? "；根级 oneOf 不支持（官方 assertObjectJsonSchema 同样要求 object 根）—— 请把「二选一」下沉到某个属性，或在工具实现里校验"
      : "";
    issues.push(`inputSchema 的根节点必须是 type: "object"（当前是 ${render(schema.type)}）${hint}`);
  }
  walk(schema, "inputSchema", issues, new Set());
  return issues;
}

/** 校验并在不合法时抛 `ToolSchemaError`。注册表在 `add()` 里调它 —— 装配期就炸。 */
export function assertSchema(toolName: string, schema: unknown): void {
  const issues = checkSchema(schema);
  if (issues.length > 0) throw new ToolSchemaError(toolName, issues);
}

function walk(node: Record<string, unknown>, path: string, issues: string[], seen: Set<object>): void {
  if (seen.has(node)) {
    issues.push(`${path}：schema 出现了循环引用（同一对象被自己包含）`);
    return;
  }
  seen.add(node);

  const type = node.type;
  const typed = typeof type === "string" && (TYPES as readonly string[]).includes(type);

  // ── 1. 关键字白名单：不认识就拒绝（并猜你本来想写哪个）──
  for (const key of Object.keys(node)) {
    if (CONSTRAINT_KEYWORDS.includes(key) || ANNOTATION_KEYWORDS.includes(key)) continue;
    const unsupported = UNSUPPORTED[key];
    if (unsupported !== undefined) {
      issues.push(`${path}.${key}：本项目的校验器不支持这个关键字 —— ${unsupported}`);
      continue;
    }
    issues.push(`${path}.${key}：不认识的关键字${suggest(key, [...CONSTRAINT_KEYWORDS, ...ANNOTATION_KEYWORDS])}`);
  }

  // ── 1.5 注解 ──
  if (node.description !== undefined && typeof node.description !== "string") {
    issues.push(`${path}.description：必须是字符串`);
  }

  // ── 2. oneOf：与 type 互斥，且不能和任何"同级约束"同用（照官方子集）──
  if (Object.hasOwn(node, "oneOf")) {
    if (Object.hasOwn(node, "type")) issues.push(`${path}：不能同时声明 type 和 oneOf`);
    for (const key of ONE_OF_SIBLING_KEYWORDS) {
      if (Object.hasOwn(node, key)) issues.push(`${path}.${key}：不能与 oneOf 同用（官方同样拒绝）`);
    }
    const branches = node.oneOf;
    if (!Array.isArray(branches) || branches.length < 2) {
      issues.push(`${path}.oneOf：必须是至少 2 个分支的数组（"恰好满足一支"才有意义）`);
    } else {
      branches.forEach((branch, index) => {
        const branchPath = `${path}.oneOf[${index}]`;
        if (!isRecord(branch)) {
          issues.push(`${branchPath}：必须是 schema 对象`);
          return;
        }
        walk(branch, branchPath, issues, seen);
      });
    }
    seen.delete(node);
    return;
  }

  // ── 3. type ──
  if (!typed) {
    issues.push(`${path}.type：必须是 ${TYPES.join(" / ")} 之一（当前是 ${render(type)}）`);
    // type 不可信时，后面的"放错位置"检查没有意义，直接返回
    return;
  }
  const t = type as JsonType;

  // ── 4. object 专属：properties / required / additionalProperties ──
  if (t === "object") {
    // 4.1 显式开放度（比 JSON Schema 默认更严：不许依赖默认值）
    if (!Object.hasOwn(node, "additionalProperties")) {
      issues.push(
        `${path}：object 节点必须显式写 additionalProperties（false = 拒绝未知参数，true = 允许），不要依赖默认值`,
      );
    } else if (typeof node.additionalProperties !== "boolean") {
      issues.push(`${path}.additionalProperties：必须是布尔值（当前是 ${render(node.additionalProperties)}）`);
    }

    // 4.2 properties
    let propNames: string[] = [];
    if (node.properties !== undefined) {
      if (!isRecord(node.properties)) {
        issues.push(`${path}.properties：必须是对象（属性名 → 子 schema）`);
      } else {
        propNames = Object.keys(node.properties);
        for (const [name, child] of Object.entries(node.properties)) {
          if (!isRecord(child)) {
            issues.push(`${path}.properties.${name}：必须是 schema 对象`);
            continue;
          }
          walk(child, `${path}.properties.${name}`, issues, seen);
        }
      }
    }

    // 4.3 required：必须是数组、不能重复、每个名字都要在 properties 里（官方同样要求）
    if (node.required !== undefined) {
      if (!Array.isArray(node.required)) {
        issues.push(`${path}.required：必须是字符串数组`);
      } else {
        const seenNames = new Set<string>();
        for (const name of node.required) {
          if (typeof name !== "string") {
            issues.push(`${path}.required：只能包含字符串（当前有 ${render(name)}）`);
            continue;
          }
          if (seenNames.has(name)) issues.push(`${path}.required：重复声明了 "${name}"`);
          seenNames.add(name);
          if (node.properties !== undefined && !propNames.includes(name)) {
            issues.push(
              `${path}.required：要求了不存在的参数 "${name}"` +
                `${suggest(name, propNames)}（已声明的参数：${propNames.length > 0 ? propNames.join("、") : "无"}）`,
            );
          }
        }
      }
    }
  } else {
    // 放错位置 → 拒绝（否则 validate.ts 里"靠类型推断"的分支会成为第二套语义）
    for (const key of ["properties", "required", "additionalProperties"]) {
      if (Object.hasOwn(node, key)) {
        issues.push(`${path}.${key}：只能用在 type: "object" 的节点上（当前是 ${t}）`);
      }
    }
  }

  // ── 5. array 专属：items ──
  if (t === "array") {
    if (node.items !== undefined) {
      if (!isRecord(node.items)) issues.push(`${path}.items：必须是 schema 对象`);
      else walk(node.items, `${path}.items`, issues, seen);
    }
  } else if (Object.hasOwn(node, "items")) {
    issues.push(`${path}.items：只能用在 type: "array" 的节点上（当前是 ${t}）`);
  }

  // ── 6. enum：仅标量，非空，值类型必须和 type 对得上 ──
  if (node.enum !== undefined) {
    if (!SCALAR_TYPES.has(t)) {
      issues.push(`${path}.enum：只能用在标量节点上（当前是 ${t}）`);
    } else if (!Array.isArray(node.enum)) {
      issues.push(`${path}.enum：必须是数组`);
    } else if (node.enum.length === 0) {
      issues.push(`${path}.enum：不能是空数组（那样没有任何值能通过）`);
    } else {
      for (const v of node.enum) {
        if (!matches(t, v)) {
          issues.push(`${path}.enum：值 ${render(v)} 与 type "${t}" 不符`);
        }
      }
    }
  }

  seen.delete(node);
}

/** 值是否属于某个标量 type（enum 的元素校验用）。 */
function matches(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

/** 渲染一个值用于报错（截断，避免把一大段 schema 贴进错误里）。 */
function render(value: unknown): string {
  if (value === undefined) return "undefined";
  const text = typeof value === "string" ? `"${value}"` : JSON.stringify(value) ?? String(value);
  return text.length <= 60 ? text : `${text.slice(0, 60)}…`;
}

/** 拼错时给个"你是不是想写 X"——比只说不认识有用得多。 */
function suggest(word: string, candidates: readonly string[]): string {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = editDistance(word.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  // 距离 1~2 才提示；差太远就别乱猜
  return best !== undefined && bestDistance >= 1 && bestDistance <= 2 ? `（你是不是想写 "${best}"？）` : "";
}

/** 经典编辑距离（Levenshtein），只用于关键字提示。 */
function editDistance(a: string, b: string): number {
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
