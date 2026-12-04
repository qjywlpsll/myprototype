# myprototype

一个可用的 agent harness：**事件日志 + surface 投影 + turn/step 循环 + 带策略检查点的工具层**。
零运行时依赖，Node ≥ 22.6 原生跑 TypeScript（不需要 `tsc` / `tsx` / 构建步骤）。

面向"要把这个 harness 跑起来、跑完关掉、知道它管不到什么"的人。

> 已实测的环境：Windows 11 · Node  **v26.13.1** 。 个人经验融合dsh与claudecode的harness原型，重点解决记忆锚点问题，适合基于此版本扩展出任意形态的agent，不必从头搭骨架代码 linux、OS适配要替换真实sandbox，windows无物理沙箱

---

## 一、第一次跑起来（5 行）

```powershell
cd <仓库目录>
# 1) 先准备 config.json（见下），或设 $env:HARNESS_API_KEY
node src/main.ts -p "列出 src/core 下的文件"    # 一次性
node src/main.ts                                 # 交互（REPL）
node src/server/index.ts                         # Web → http://127.0.0.1:7317
```

`config.json` 含密钥、已 gitignore：**不要提交，也不要整份打印**。最小配置（或复制 `config.example.json` 再填 key）：

```json
{
  "apiKey": "sk-…",
  "baseUrl": "https://api.deepseek.com/anthropic",
  "model": "deepseek-flash"
}
```

---

## 二、启动命令

| 场景         | 命令                                                          | 说明                                                              |
| ------------ | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| 一次性       | `node src/main.ts -p "任务"` 或 `node src/main.ts "任务"` | 跑完自动退出，退出码 0                                            |
| 交互 REPL    | `node src/main.ts`                                          | 提示符下输入任务；`/help` 看命令                                |
| Web UI       | `node src/server/index.ts`                                  | 固定绑 `127.0.0.1`，端口 `PORT` 环境变量，默认 **7317** |
| 换端口       | `$env:PORT=7399; node src/server/index.ts`                  | 7317 被占时用                                                     |
| 只读/全放行  | `--policy readonly` / `--policy allow -y`                 | 见 §4.2 的模式轴                                                 |
| 完全信任     | `--policy trust`                                            | **不审批、无路径围栏、沙箱放开**，本机任意路径可读写删改（见 §4.2） |
| 换个工作目录 | `--cwd D:\some\where`                                       | ⚠️ 它会把会话目录切过去并**保留**（等于替你 `cd`）      |
| 继续旧会话   | `--resume s_xxxx`                                           | 只恢复历史，不恢复运行态（见 §4.3）                              |
| 列会话       | `node src/main.ts --list`                                   | 会话 id / 时间 / 事件数 / 首条消息                                |

`package.json` 的别名：`start` · `web` · `readonly` · `sessions` · `dev`。

### 常用参数（`node src/main.ts --help` 为准）

| 参数                                     | 作用                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `-p, --prompt <text>`                  | 一次性执行                                                                  |
| `--policy <name>`                      | `readonly` / `ask`（默认） / `allow` / `trust`                          |
| `--sandbox <mode>`                     | `read-only` / `workspace-write` / `danger-full-access`（覆盖 config） |
| `-y, --yes`                            | 自动批准所有审批（无人值守）                                                |
| `-q, --quiet`                          | 不打印工具输出                                                              |
| `--plan`                               | 计划模式开场：只读调研 → 提交计划待批                                      |
| `--cwd <dir>` / `-m, --model <name>` | 工作目录 / 覆盖模型                                                         |
| `--image <path>`                       | 附图片（可重复；png/jpg/gif/webp）                                          |
| `--no-shell` / `--no-ask`            | 不注册 `run_shell` / 不注册 `ask_user`                                  |

### 启动时它到底做了什么（影响"为什么启动慢/为什么没工具"）

1. 读 `config.json` + `HARNESS_*` 环境变量（命令行 > config > 默认）；
2. 发现 `AGENTS.md` 与 `skills/`（目录进提示词，正文按需加载）；
3. 连 `mcpServers`（**失败只打 warn，不影响启动**）；LSP 服务器是**懒启动**；
4. 按配置注册工具（没有 key / 没配置的工具**不出现**，不是"出现但报错"）；
5. Web 额外起一个 **20 秒调度循环**（`schedules.json` 里的定时任务只有 Web 宿主会触发，CLI 不注册）。

---

## 三、关闭命令

| 想做什么                     | 怎么做                                                 | 实际发生什么                                                      |
| ---------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------- |
| 一次性任务跑完               | 不用管                                                 | 进程自己退出                                                      |
| **停当前这一轮**       | 运行中按 **Ctrl+C**                              | 取消当前轮（在**步与步之间**生效），不是杀进程              |
| 退出 REPL                    | `/exit`（`/quit` 同义），或 EOF                    | 收尾 MCP 子进程后退出                                             |
| 关 Web 服务                  | 前台 **Ctrl+C**                                  | 触发 SIGINT/SIGTERM → 关 MCP、shell 会话、job、LSP → `exit 0` |
| 关后台起的 Web               | `taskkill /PID <pid> /T /F`                          | `/T` 连子进程一起杀                                             |
| 找是谁占着端口               | `Get-NetTCPConnection -LocalPort 7317 -State Listen` | 看 `OwningProcess`，再 `Get-Process -Id <pid>`                |
| **只停运行，不停服务** | `POST /api/stop`                                     | 页面上的"停止"就是它                                              |

**残留检查**：MCP / LSP / 持久 shell 都是子进程。正常 Ctrl+C 会收尾；被 `taskkill` 硬杀的，去任务管理器确认没有孤儿 `node.exe`。

---

## 四、能力边界

### 4.1 它有什么工具

| 类别 | 工具                                                                                                   | 关键限制                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文件 | `read_file` `write_file` `edit_file` `multi_edit` `glob` `grep` `list_dir`               | 受 policy 路径围栏约束（`trust` 下无围栏、可碰本机任意路径）；`edit_file` 要求 `old_string` 唯一；`multi_edit` 一次多处且原子（任一处对不上则整体不写）；`glob` 按文件名/路径找文件；`grep` 支持 ignore_case / files_with_matches / count |
| 命令 | `run_shell`                                                                                          | 持久会话（cd/变量活过调用）；**heredoc 会吞哨兵 → 超时**；超时即杀                                                                                                                         |
| 后台 | `job_list` `job_output` `job_kill`                                                               | 独立进程，**不共享**持久 shell 的 cd/变量；日志落 `shell-output/`                                                                                                                         |
| 联网 | `web_search` `web_fetch`                                                                           | 走 DeepSeek API；**服务端在 ~20,480 字符处就截断**（比我们的 30k 上限更小）                                                                                                                 |
| 语义 | `lsp`（诊断 + 4 个导航）                                                                             | 只有 `extensions` 配了的语言；TS 需要工作区里有 **TS 5.x**                                                                                                                                |
| 问人 | `ask_user`                                                                                           | 真的停下来等；CLI 每题只读一行；Web 是卡片                                                                                                                                                        |
| 状态 | `todo_write` · `get_goal`/`create_goal`/`update_goal` · `exit_plan_mode` · `schedule_*` | goal 自动续行单次运行最多 8 轮；`schedule` 只有 Web 宿主注册                                                                                                                                    |
| 知识 | `skill` · `anchor`（约束锚点）                                                                    | 技能只有一行目录进提示词，正文按需加载                                                                                                                                                            |
| 历史 | `session_list` `session_search` `session_read`                                                   | 原始检索，**不是**"记住结论"的长期记忆                                                                                                                                                      |
| 编排 | `subagent` / `subagent_fork` / `workflow` · `send_message` / `interrupt_agent`              | 子代理跑自己的 loop；`tools` 可再收窄工具面；报告转交前**审核**（`subagentReview`，默认开），超长报告落盘 `sessions/subagent-output/`；`workflow` 跑在 `node --permission` 子进程 |
| 外部 | `mcp__<server>__<tool>`                                                                              | 只有 **stdio**；只有 tools（prompts/resources 没做）                                                                                                                                        |

### 4.2 两组模式轴（最容易搞混）

| 轴                | 取值                                                                            | 管什么                                                 | 默认                                   |
| ----------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------- |
| **policy**  | `readonly` / `ask` / `allow` / `trust`                                   | 工具**能不能做**（按 risk：read/write/exec/net） | `ask`                                |
| **sandbox** | `read-only` / `workspace-write` / `danger-full-access` + `sandboxShell` | 命令**在哪跑**（OS 级隔离）                      | `read-only` + `sandboxShell: true` |

**这两条不是一回事**：policy 描述"工具本身的直接副作用"，sandbox 描述"进程被关在什么笼子里"。

**`trust`（完全信任）是唯一会改沙箱的策略。** `readonly` / `ask` / `allow` 只管"要不要审批"，
工作区外的写仍然受 sandbox 约束 —— 每次越界写都要在**那一次调用**里带 `sandbox_permissions` + `justification`
申请升权（**只对当次生效**，下一次还得再申请）。`trust` 把生效沙箱直接抬到 `danger-full-access`：
不弹审批、不挂路径围栏，本机任意路径可读 / 可写 / 可删改，shell 也不再要求沙箱后端 ——
适合"这台机器本身就是我的沙箱"的场景。

它**只由用户显式选择生效**（`--policy trust`、REPL `/policy trust`、`HARNESS_POLICY=trust`、Web 页面的策略下拉），默认仍是 `ask`。
在 `trust` 下 `/sandbox` 的切换不会生效（会被策略盖住），切回其它策略后会话里的沙箱模式自动恢复。

**Windows 上的硬事实**（实测三种模式）：

```
read-only          → 拒绝：SANDBOX_UNAVAILABLE
workspace-write    → 拒绝：SANDBOX_UNAVAILABLE
danger-full-access → 放行（backend=none）
```

原生 Windows 没有零依赖沙箱后端（DSH 要 koffi FFI，Claude 直接不支持），所以受限模式 **fail-closed**：不给假的隔离。
要在这台机器上跑 shell，要么 `sandboxShell: false`（**审批即边界**），要么 `danger-full-access`。

> 一句话：**在 Windows 上，shell 的边界是"审批 + 你的判断"，不是操作系统隔离。**

### 4.3 明确的"做不到"

- **单用户单会话**：没有多租户、没有鉴权、没有并发用户隔离。
- **Web 每次运行是独立 session，没有 resume**；CLI `--resume` 只恢复历史，**不恢复**提问通道/运行态/armed goal。
- **没有长期记忆**：只有"读历史原文"的检索，没有"提炼成结论"的记忆层。
- **无 PTY / 无交互 stdin**：跑不了 REPL 式调试器；前台命令超时就是杀。
- **沙箱只覆盖 workflow**：文件级真隔离，但**不限制网络**；不保护 `run_shell`。
- **MCP 只有 stdio + tools**，无重连、无 OAuth、无 `tools/list_changed`；**LSP 只有 stdio**。
- **联网不做 JS 渲染 / PDF / 二进制**；`web_fetch` 只能抓"会话里出现过的 URL"。
- **图片不缩放、不剥 EXIF**；无音频/视频；单条最多 20 张、单张 ≤3.75MB、单边 ≤2000px。
- **浏览器**只有 Playwright MCP 一个提供方，默认关闭（`browserUse.enabled=false`）。
- **没有轮次上限**（`maxStepsPerTurn: 0` = 不限）；出口只有"没欠账 + 没人塞输入"。
- **根级 `oneOf` 不可表达**（官方也只允许 object 根），"二选一"只能在运行时校验。
- **上游可能改你的参数**（实测数字进 `type:string` 会变成字符串），下游兜不住。
- 预算相关：`contextBudget` 1,000,000 · 压缩阈值 0.8 · `maxTokens` 16384（输出上限）· `llmIdleTimeoutMs` 120 s（空闲超时：多久没收到数据就放弃，可重试）· `breakerThreshold` 3 / `breakerCooldownMs` 30 s（熔断：连续失败就停止打下游，冷却后放一个探针）。

### 4.4 安全边界：哪些是真隔离，哪些只是约定

| 层                       | 是不是边界                       | 靠什么                                                                                   |
| ------------------------ | -------------------------------- | ---------------------------------------------------------------------------------------- |
| policy 路径围栏          | **语义边界**，不是 OS 沙箱 | 工具实现里判断路径是否在 cwd 内                                                          |
| `policy=trust`           | **不是边界**（主动放弃）   | 不审批 + 沙箱强制 `danger-full-access`；写 / 删 / 执行不再有任何围栏                |
| `run_shell`（Windows） | **审批即边界**             | policy + 人工确认；`sandboxShell:false`                                                |
| `workflow`             | **真边界**（文件级）       | `node --permission` 子进程，无 fs 权限即 `ERR_ACCESS_DENIED`                         |
| shell（Linux/macOS）     | 真边界                           | bwrap / sandbox-exec（`detectBackend()` 自动选）                                       |
| MCP / LSP 子进程         | **不是**                   | 环境清洗（剔除 `KEY/PASSWORD/SECRET/TOKEN` + `HARNESS_*`），但仍继承父进程的文件权限 |
| 联网外发                 | 部分                             | 只能抓会话中出现过的 URL（防外泄）；服务端拒私有地址（实测 `127.0.0.1` → 403）        |
| 日志                     | 不是                             | 完整记录命令与输出 → **别把密钥放进命令**                                         |

---

## 五、日志真源在哪（最重要的一节）

> **日志是唯一真源。** 模型看到的不是日志，而是从日志**投影**出来的消息；压缩只改视图，日志只追加、永不修改。

### 5.1 目录

| 路径                               | 是什么                                              | 位置由谁决定                                  |
| ---------------------------------- | --------------------------------------------------- | --------------------------------------------- |
| `<项目根>\sessions\s_<id>.jsonl` | **事件日志（真源）**，一行一个事件            | `HARNESS_SESSIONS_DIR` 可覆盖（默认项目根） |
| `...\sessions\attachments\`      | 图片附件                                            | **跟随 `cwd`**                        |
| `...\sessions\shell-output\`     | 长命令输出 / 后台任务日志                           | **跟随 `cwd`**                        |
| `...\sessions\subagent-output\`  | 子代理超长报告（完整版）                            | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\schedules.json`    | Host 级定时任务（Web 才创建）                       | **跟随 `cwd`**                        |
| `...\sessions\human-activity.json` | 跨进程人工活动打点（定时任务 `require_idle` 靠它判断"人还在不在"） | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\approvals.json`    | Web"这条命令别再问"的永久批准                       | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\index.json`        | 会话整理状态（标题 / 归档），**不是**对话内容 | 跟随 `SESSIONS_DIR`                         |

默认 `cwd` = 项目根，所以都在 `<项目根>\sessions\` 下。
⚠️ **一旦用 `--cwd` 换目录，它们会分裂**：jsonl 仍在项目根，附件/长输出/定时任务跑到新 cwd 的 `sessions\` 里。

### 5.2 怎么用这份日志

```powershell
node src/main.ts --list                    # 会话 id / 时间 / 事件数 / 首条消息
node src/main.ts --resume s_xxxx           # 继续某个会话
# REPL 里：
/surface    # 当前 surface（模型真正看到的消息）
/stats      # 步数/轮次/token
/anchors    # 约束锚点
/prompt     # 系统提示词段位
```

- 事件类型很全：`turn/*` `step/*` `user/message` `assistant/message` `tool/call|result` `compaction/*` `prune/*` `subagent/*` `workflow/*` `goal/*` `todo/write` `runtime/context` `ask/*` 等；
- **日志里有事件 ≠ 模型能看到**：只有 `system/message`、`user/message`、`assistant/message`、`tool/result`、`developer/message`（以及约束锚点）能进 surface；
- 可以直接读 jsonl（一行一个 JSON）；不要手改，改了就破坏"可重放"；
- 敏感：日志含完整工具参数与输出 —— 不要随手贴到聊天里、不要提交。
- Web 输入框上方有「压缩」按钮：手动触发一次压缩（模型生成检查点记录 + 一条 replace 事件遮蔽旧节点）。**日志不删**，只是 surface/投影变短；侧栏的 日志/surface/投影 三个数字会立刻体现效果。

> 区分：**DeepSeek Harness 本体**（GUI）也有自己的日志，在 `%USERPROFILE%\.dsh\sessions\<工作区转义名>\session.v4.jsonl.zstd`（zstd 压缩）。那是另一个系统的日志，和本项目的 `sessions\` 无关。

---

## 六、排障速查

| 症状                                  | 先看什么                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 启动即崩、`Unhandled 'error' event` | **端口被占**（EADDRINUSE）。换 `PORT` 或关旧实例                                                         |
| "用着用着突然不动"                    | 多半是 `max_tokens` 截断 / 空回复 / 正卡在审批或提问（页面无提示时先看终端 stderr）                            |
| 工具被拒绝                            | 读 `tool_result` 里的**理由**：policy 拒绝、沙箱 `SANDBOX_UNAVAILABLE`、还是用户拒绝——三者要分清     |
| 模型说没这个工具                      | 工具是"有条件才注册"：没 key 不注册 `web_*`、没配 `lspServers` 不注册 `lsp`、非 TTY 不注册 `ask_user`    |
| `run_shell` 超时                    | heredoc/多行字符串吞了哨兵行；或沙箱受限模式没有后端（Windows 上要 `sandboxShell:false`）                      |
| 会话目录太大                          | 备份后清理 `sessions\*.jsonl`；`--resume` 的会话别删                                                         |
| 子代理报告结尾像被截断                | 先看通知里的"报告共 N 字符"：超出 `subagentReportChars`（默认 12000）的部分在 `sessions/subagent-output/` 里 |
| LLM 400 `each tool_use must have a single result` | 投影层已会把 tool_result 重排到 tool_use 后面并去重；仍报错说明**跑的是旧进程**（重启 Web/CLI）。日志里若出现 `tool_use` 与结果之间插了 user 消息（后台任务通知），是旧版本并发写历史留下的痕迹，新代码已从源头修复 |
| 定时任务误触发 / 该跑不跑 | `require_idle` 看的是**跨进程**人工活动：CLI 发消息、Web 页面可见时的心跳都算"人在"；页面可见时不会触发，切后台/关页面超过 `idle_after_ms` 才跑。查 `sessions\human-activity.json` 时间戳。投递目标：`this_session` 追加到你最后使用的会话（打点 `sessions\last-active-session.json`，宿主重启也能找回）；`new` 才另开会话，带 `session_key` 时固定复用（`lastSessionId` 持久化在 `schedules.json`） |

---

## 七、目录地图

```
<项目根>\
  README.md            本文件（使用指南：启动/关闭/边界/日志）
  config.json          配置（含密钥，gitignore；首次运行复制 config.example.json 再填 key）
  config.example.json  配置模板（占位 key，可提交）
  package.json / pnpm-lock.yaml
  src\                 domain → core → {adapters, tools} → cli → main
  skills\              项目技能（SKILL.md；目录进提示词，正文按需加载）
  sessions\            事件日志真源 + 附件/长输出/子代理报告（gitignore）
```

> 开发过程记录（机制规格、学习笔记、交接与踩坑）在本地 `开发记录/`，**不纳入版本控制**。

---

## 八、开发

```powershell
node src/main.ts --list       # 冒烟：确认仓储与配置能起来
```

约定：零运行时依赖、不装懂（没验过就说没验过）、一次只做一件。
