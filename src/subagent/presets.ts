/**
 * 子代理预设（角色档位）。
 *
 * 对照 Claude Code 的两个内置子代理，但**不新增机制**——它是三件已有东西的组合：
 *
 *   工具白名单  +  专用系统提示词  +  深度档位（步数预算）
 *
 * 为什么值得做：
 *  - 只读角色拿到全套工具时，会误以为自己能改文件，先尝试再失败，白烧一轮；
 *  - 工具面越窄，模型的选择质量越高（这也是我们一直强调"工具要少而准"）；
 *  - 检索型任务不需要写权限，收窄后连"要不要写"的犹豫都消失了。
 */

export type Thoroughness = "quick" | "medium" | "thorough";

export interface Preset {
  name: string;
  description: string;
  /** 允许的工具白名单；不填表示全部（general） */
  tools?: readonly string[];
  /** 追加到子代理系统提示词的段落 */
  guidance: string;
  /** 按深度档位覆盖单轮最大步数 */
  steps: Record<Thoroughness, number>;
}

const READ_ONLY_TOOLS = ["read_file", "list_dir", "grep"] as const;

export const PRESETS: Record<string, Preset> = {
  general: {
    name: "general",
    description: "通用子代理，拥有全部工具，适合自包含的修改/实现类任务",
    guidance: "",
    steps: { quick: 12, medium: 24, thorough: 40 },
  },

  explore: {
    name: "explore",
    description: "只读检索子代理：在大代码库里定位事实，绝不修改任何文件",
    tools: READ_ONLY_TOOLS,
    guidance: `你是一个**只读检索**子代理（Explore）。你只有 read_file / list_dir / grep 三个工具，没有写权限。

工作方式：
- 目标是用最少的读取次数，把事实定位清楚：哪个文件、哪一行、什么内容。
- 先用 grep 缩小范围，再 read_file 确认；不要一上来就整文件读。
- 结论必须带**精确路径与行号**，并附上你依据的原文片段（短引用即可）。
- 不确定就说不确定，不要猜；猜错的定位比没找到更贵。
- 如果任务需要修改文件，直接说明"这是检索子代理，无写权限"，并把该改的位置写清楚。`,
    steps: { quick: 6, medium: 14, thorough: 28 },
  },

  plan: {
    name: "plan",
    description: "只读规划子代理：调研代码库并产出可执行方案，不执行任何修改",
    tools: READ_ONLY_TOOLS,
    guidance: `你是一个**只读规划**子代理（Plan）。你只有 read_file / list_dir / grep 三个工具，没有写权限，也不执行任何改动。

你的产物是一份**可执行的方案**，而不是行动。严格按这个结构输出：

## 目标
- 一句话说明要达成什么

## 现状
- 带路径与行号的关键事实（代码结构、现有实现、约束）

## 方案
- 分步骤写，每步说明改哪个文件、改成什么样（可以给代码片段，但不要真的改）

## 风险与取舍
- 可能踩的坑、被否掉的替代方案及原因

## 验证方式
- 怎么确认做对了（命令、测试、检查点）

规则：
- 不要执行修改；不要调用写工具（你没有）。
- 事实必须来自你实际读到的内容，不要凭印象编造路径。
- 方案要小步可验证，不要一次给一个巨型改动。`,
    steps: { quick: 8, medium: 18, thorough: 32 },
  },
};

export const PRESET_NAMES = Object.keys(PRESETS);

export function resolvePreset(name?: string): Preset {
  const key = (name ?? "general").toLowerCase();
  const preset = PRESETS[key];
  if (!preset) {
    throw new Error(`未知的子代理预设 "${name}"。可用：${PRESET_NAMES.join(" / ")}`);
  }
  return preset;
}

export function resolveThoroughness(value?: string): Thoroughness {
  const v = (value ?? "medium").toLowerCase();
  if (v === "quick" || v === "medium" || v === "thorough") return v;
  throw new Error(`未知的深度档位 "${value}"。可用：quick / medium / thorough`);
}
