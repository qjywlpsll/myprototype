/**
 * 部署级提示词覆盖。
 *
 * 0.5 之后，系统提示词由 `core/system-prompt.ts` 的**段位注册表**装配：
 * 身份/环境/工具自带段位/输出规范。这里只剩一件事：
 * **工作目录里有 `SYSTEM.md` 就整段覆盖**（部署配置，不是引擎逻辑）。
 *
 * 为什么覆盖放在 cli 层：它属于"这个部署长什么样"，不是循环该知道的。
 */

import fs from "node:fs";
import path from "node:path";

/** 工作目录里有 SYSTEM.md 就用它整段覆盖装配结果；没有则返回 undefined（走段位装配）。 */
export function readSystemPromptOverride(cwd: string): string | undefined {
  const p = path.join(cwd, "SYSTEM.md");
  if (!fs.existsSync(p)) return undefined;
  const text = fs.readFileSync(p, "utf8").trim();
  return text.length > 0 ? text : undefined;
}
