/** 路径常量。放在 core 里，避免 core 反过来依赖 adapters/config。 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 项目根目录（src/core → ../..） */
export const PROJECT_ROOT = path.resolve(HERE, "..", "..");

/** 会话日志目录，可用 HARNESS_SESSIONS_DIR 覆盖（测试用） */
export const SESSIONS_DIR = process.env.HARNESS_SESSIONS_DIR
  ? path.resolve(process.env.HARNESS_SESSIONS_DIR)
  : path.join(PROJECT_ROOT, "sessions");
