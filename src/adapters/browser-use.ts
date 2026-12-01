/**
 * 浏览器操作（1.6）——**对齐 DSH 的提供方模型：不自己写浏览器自动化，而是接一个浏览器 MCP 提供方**。
 *
 * ============================================================================
 * 为什么是 MCP，而不是自己写一套 playwright 封装
 * ============================================================================
 *
 * DSH 的 `browser-use` 组只做两件事：① 一个**独占的提供方注册位**；② 按 Session 管理浏览器生命周期。
 * 真正的浏览器能力来自实验性提供方：`browser-use-playwright-mcp` / `browser-use-chrome-devtools-mcp` /
 * `browser-use-stagehand-native`。Claude Code 也一样——它没有内置浏览器工具（只有 WebFetch/WebSearch），
 * 浏览器能力靠 MCP/插件提供。
 *
 * 所以我们的对齐方式是：**配置 → 一条 Playwright MCP 的服务器配置**，工具（`mcp__browser__*`）
 * 由 1.3 的 MCP 客户端注册；截图是 MCP 的 image 块，走 1.7 的附件管道进模型。
 *
 * 和 DSH 的已知差异（如实记）：DSH 的浏览器**属于一个活跃 Session**（跨轮复用、释放时关闭、attach 模式
 * 拒绝第二个 Session）；我们是**进程级**连接。CLI 一次运行就是一个进程，语义等价；Web 服务里多个连续
 * 运行会共用同一个浏览器（后续真需要再补 per-run 连接）。
 *
 * ============================================================================
 * 配置
 * ============================================================================
 *
 *   "browserUse": {
 *     "enabled": false,        // 默认关：npx 首次启动要下载包，不能悄悄替用户决定
 *     "mode": "launch",        // launch=自己起一个；attach=接已有浏览器（需要 endpoint）
 *     "headless": true,
 *     "browser": "chrome",     // 用本机 Chrome（playwright 自己的浏览器要另外下载）
 *     "endpoint": "http://127.0.0.1:9222"   // attach 模式必填（CDP 调试端点）
 *   }
 */

import type { McpServerConfig } from "../mcp/client.ts";

/** 浏览器提供方（目前只有 Playwright MCP；DSH 的另外两个提供方先不做）。 */
export type BrowserProvider = "playwright";

export interface BrowserUseConfig {
  enabled: boolean;
  /** launch：自己启动一个浏览器；attach：接管一个已有浏览器（保留登录态/标签页） */
  mode: "launch" | "attach";
  provider?: BrowserProvider;
  headless?: boolean;
  /** Chromium 可执行文件（launch 模式） */
  executablePath?: string;
  /** Playwright 的 browser 通道：chrome / chromium / msedge / firefox / webkit */
  browser?: string;
  /** attach 模式的 CDP 调试端点 */
  endpoint?: string;
  /** 单次工具调用超时（毫秒），默认 60s */
  toolCallTimeoutMs?: number;
}

export interface ExpandedBrowser {
  server: McpServerConfig;
  /** 配置有问题时给出原因（不启动） */
  problem?: string;
}

export const BROWSER_SERVER_NAME = "browser";

/** Playwright MCP 的固定版本（DSH 也锁定版本：上游工具名会变，不能让 npx 漂移）。 */
export const PLAYWRIGHT_MCP_SPEC = "@playwright/mcp@0.0.55";

/**
 * 把 `browserUse` 配置展开成一条 MCP 服务器配置。
 * 用 `npx --yes` 启动（Windows 上 .cmd 包装需要 shell）。
 */
export function expandBrowserUse(config: BrowserUseConfig, cwd: string): ExpandedBrowser {
  const provider = config.provider ?? "playwright";
  if (provider !== "playwright") {
    return { problem: `不支持的浏览器提供方：${String(provider)}（目前只有 playwright）`, server: placeholderServer(cwd) };
  }
  if (config.mode === "attach" && !config.endpoint) {
    return { problem: "attach 模式必须给 endpoint（已有浏览器的 CDP 调试地址，例如 http://127.0.0.1:9222）", server: placeholderServer(cwd) };
  }

  const args = ["--yes", PLAYWRIGHT_MCP_SPEC];
  if (config.mode === "attach") {
    args.push("--cdp-endpoint", String(config.endpoint));
  } else {
    if (config.headless !== false) args.push("--headless");
    if (config.browser) args.push("--browser", config.browser);
    if (config.executablePath) args.push("--executable-path", config.executablePath);
  }

  return {
    server: {
      command: "npx",
      args,
      shell: true,
      cwd,
      risk: "net",
      timeoutMs: config.toolCallTimeoutMs ?? 60_000,
      // DSH 会清掉继承的 PLAYWRIGHT_MCP_*：父进程一个同名变量就能替换掉这里的启动参数
      stripEnvPrefixes: ["PLAYWRIGHT_MCP_", "PLAYWRIGHT_BROWSERS_PATH"],
    },
  };
}

function placeholderServer(cwd: string): McpServerConfig {
  return { command: "npx", args: [], shell: true, cwd, risk: "net" };
}

/**
 * 浏览器工具的提示词指引。
 *
 * 为什么要单独一段：Playwright MCP 的工具名/参数是上游约定的（navigate/snapshot/click…），
 * 模型如果按自己想象的 DOM API 去调，浪费十几步才反应过来。这段把"正确用法"压缩成几行。
 */
export function browserPromptText(): string {
  return `关于浏览器操作（mcp__${BROWSER_SERVER_NAME}__*）：
- 流程：\`browser_navigate\` 打开页面 → \`browser_snapshot\` 拿**可交互元素的 ref**（页面结构的文本快照）→ 用 \`browser_click\` / \`browser_type\` 传 ref 操作 → 再 snapshot 确认结果。
- **截图**（browser_take_screenshot）返回的是图片：你能直接看到；文本里那行 \`[图片已作为图像内容附上]\` 是说明。坐标 1:1 对应原图。
- 不要频繁截图：snapshot（文本）更省上下文；只在需要看视觉样式/画布/验证排版时截图。
- 登录态/标签页在**同一个浏览器进程**里跨轮保留（launch 模式每次进程新起；attach 模式接管已有浏览器）。
- 工具默认 risk=net：只读策略会拒绝、ask 策略会要用户批准 —— 这是故意的。
- 操作完不要留着后台标签页/进程；一次任务结束就结束，不要把浏览器当存储。`;
}
