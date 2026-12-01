/**
 * 子进程环境清洗（MCP / LSP / 以后的子进程工具共用）。
 *
 * 为什么必须做：工具的配置里只该写"这个服务器需要什么"，不该让子进程**顺带继承**
 * 父进程的 API key / token。一次疏忽就是把密钥交给第三方命令。
 *
 * 规则照 DSH：剔除名字匹配 `KEY|PASSWORD|SECRET|TOKEN` 的变量，以及我们自己的
 * `HARNESS_*`；配置里显式给的 `env` 再叠加回来（用户的明确选择）。
 */

/** 会被清洗掉的变量名模式（大小写不敏感）。 */
const SENSITIVE_NAME = /(KEY|PASSWORD|SECRET|TOKEN)/i;

export function scrubEnv(
  parent: NodeJS.ProcessEnv,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (SENSITIVE_NAME.test(key)) continue;
    if (key.startsWith("HARNESS_")) continue;
    out[key] = value;
  }
  return { ...out, ...(extra ?? {}) };
}
