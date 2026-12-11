# myprototype

一个可用的 agent harness：**事件日志 + surface 投影 + turn/step 循环 + 带策略检查点的工具层**。
零运行时依赖，Node ≥ 22.6 原生跑 TypeScript（不需要 `tsc` / `tsx` / 构建步骤）。

面向"要把这个 harness 跑起来、跑完关掉、知道它管不到什么"的人。

（2026年12月12日暂停更新，系统级架构需要从新设计，这块个人有一些环节没有想明白，目前为学习状态，后续准备修改整体架构，增加多个功能模块，同时rag混排系统，关键词语义检索选型要设计接入，记忆系统依然要优化，我发现不能做到完美，能做的只有取舍）

> 已实测环境：**Windows 11 · Node v26.13.1**。融合 DSH 与 Claude Code 的思路，重点解决**记忆锚点与长会话、任务连续性**：事件日志是唯一真源，长期记忆分 L1/L2/L3 三层，员工 / 任务板 / 触发层让"一件事可以持续很久"。适合以此为骨架扩展任意形态的 agent。Linux/macOS 可接真实沙箱；Windows 没有物理沙箱（见 §4.4）。

## 最新更新（2026-12-09 / 12-10）

- **记忆看板**：Web 右上角「记忆」→ L3 身份 / L2 场景 / L1 事实 / 技能沉淀 / 员工；L2 → L1 → L0 按 id 级联，L1 可按关键词 / 结论 / 候选 / 失效筛选并回溯 `sessionId:seq` 原文。
- **L0→L1 粒度**：蒸馏改为**关键词条目（kind=keyword）**与**结论条目（kind=conclusion）**分开存，不再把一段对话压成几条事件；每块最多 12 条结论 + 8 个关键词，单次最多 96 + 64。
- **L1→L2**：场景从**关键词维度 + 结论列表**合成（正文含「关键词脉络 / 关键结论」），至少 1 条结论才合成。
- **L3**：看板可直接编辑保存（写 `L3-history.jsonl`），超过 1200 字拒绝。
- **技能沉淀（craft）**：`memory/craft.jsonl` + `craft_search` / `craft_read` / `craft_write`，记录命令 / 做事方式 / 常用路径 / 环境事实 / 现有技能索引，**不常驻上下文**，按需读取。
- **员工汇报对象**：`Employee.reportTo` 缺省跟随当前主会话；`staff_rebind` / 看板「员工」页 / `POST /api/staff/report-target` 可改；指向非当前会话时先落 `sessions/staff/reports/<sessionId>.jsonl` 队列，等该会话下一轮注入。
- **主 agent 调度者定位**：`leadCoordinator`（默认开）让提示词要求开发 / 测试 / 写文件 / 跑命令派给员工或子代理，只读动作可自己做（只改提示词，不删工具）。
- **员工记忆看板**：看板作用域可切到员工，L3 / L2 / L1 与汇报对象一起可见 / 可改。

---

## 一、第一次跑起来（5 行）

```powershell
cd <仓库目录>
# 1) 准备 config.json（复制 config.example.json 再填 key），或设 $env:HARNESS_API_KEY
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

`config.example.json` 里有 `memory` / `staff` / `triggers` 等完整字段与默认值。

---

## 二、启动命令

| 场景         | 命令                                                          | 说明                                                                       |
| ------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 一次性       | `node src/main.ts -p "任务"` 或 `node src/main.ts "任务"` | 跑完自动退出，退出码 0                                                     |
| 交互 REPL    | `node src/main.ts`                                          | 提示符下输入任务；`/help` 看命令                                         |
| Web UI       | `node src/server/index.ts`                                  | 固定绑 `127.0.0.1`，端口 `PORT` 环境变量，默认 **7317**          |
| 换端口       | `$env:PORT=7399; node src/server/index.ts`                  | 7317 被占时用                                                              |
| 只读/全放行  | `--policy readonly` / `--policy allow -y`                 | 见 §4.2 的模式轴                                                          |
| 完全信任     | `--policy trust`                                            | **不审批、无路径围栏、沙箱放开**，本机任意路径可读写删改（见 §4.2） |
| 换个工作目录 | `--cwd D:\some\where`                                       | ⚠️ 它会把运行时数据目录切过去并**保留**（等于替你 `cd`）         |
| 继续旧会话   | `--resume s_xxxx`                                           | 只恢复历史，不恢复运行态（见 §4.3）                                       |
| 列会话       | `node src/main.ts --list`                                   | 默认只列顶层会话（员工会话隐藏）                                           |
| 列全部会话   | `node src/main.ts --list --all`                             | 连子代理会话一起列（员工会话仍隐藏，用 `/staff` 看）                     |

`package.json` 的别名：`start` · `web` · `readonly` · `sessions` · `dev`。

### 常用参数（`node src/main.ts --help` 为准）

| 参数                                     | 作用                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `-p, --prompt <text>`                  | 一次性执行                                                                  |
| `--policy <name>`                      | `readonly` / `ask`（默认） / `allow` / `trust`                      |
| `--sandbox <mode>`                     | `read-only` / `workspace-write` / `danger-full-access`（覆盖 config） |
| `-y, --yes`                            | 自动批准所有审批（无人值守）                                                |
| `-q, --quiet`                          | 不打印工具输出                                                              |
| `--plan`                               | 计划模式开场：只读调研 → 提交计划待批                                      |
| `--cwd <dir>` / `-m, --model <name>` | 工作目录 / 覆盖模型                                                         |
| `--image <path>`                       | 附图片（可重复；png/jpg/gif/webp）                                          |
| `--no-shell` / `--no-ask`            | 不注册 `run_shell` / 不注册 `ask_user`                                  |
| `--list` / `--all` / `--resume`    | 列会话（顶层 / 含子代理） / 继续会话                                        |

### 启动时它到底做了什么（影响"为什么启动慢/为什么没工具"）

1. 读 `config.json` + `HARNESS_*` 环境变量（命令行 > config > 默认）；
2. 确保 `sessions/` 存在；确定附件存储、记忆目录（`memory/`）、大对象目录（`blobs/`）等运行时路径；
3. 发现 `AGENTS.md` 与 `skills/`（目录进提示词，正文按需加载）；
4. 连 `mcpServers`（**失败只打 warn，不影响启动**）；LSP 服务器是**懒启动**；
5. 按配置注册工具（没有 key / 没配置的工具**不出现**，不是"出现但报错"）；
6. 读 / 恢复会话；**`staff.enabled=true` 时**再装任务板 + 派发器，**且 `triggers.enabled=true` 时**装触发层（inbox 监听 / webhook / 定时器）；
7. Web 宿主额外起：**20 秒调度循环**（`schedules.json` 的定时任务只有 Web 会触发，CLI 不注册 `schedule_*`）、SSE 心跳、跨进程人工活动打点。

### Web 页面（面板速览）

- **顶栏**：模型 chip、策略下拉（`readonly/ask/allow/trust`）、**压缩**按钮（手动压缩上下文）、停止；
- **左栏**：会话列表（新建 / 重命名 / 归档 / 删除 / 分章）、员工区（staff 开启时）、状态卡（会话 / 锚点 / 计划模式 / 目标 / 任务清单 / 子代理）；
- **右侧**：任务板卡、触发器卡（`staff` + `triggers` 开启时）；
- **记忆看板**：右上角「记忆」→ L3 身份 / L2 场景 / L1 事实 / 技能沉淀 / 员工；L2 → L1 → L0 按 id 级联，L1 可回溯 `sessionId:seq` 原文；
- **输入区**：发送消息；运行中可补充（排队 / steer）、审批卡、提问卡、附图；
- 员工会话在左侧点开是**只读视图**，查看时下一条消息仍发给 leader。

关键接口（全部同源，零依赖 `node:http` + SSE）：

| 类别               | 接口                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| 页面 / 事件        | `GET /` · `GET /api/events`（SSE，`?since=N`） · `GET /api/state`                                              |
| 运行               | `POST /api/run` · `/api/queue`（运行中排队） · `/api/steer`（运行中补充） · `/api/stop`                       |
| 审批 / 提问        | `POST /api/approve` · `POST /api/answer`                                                                            |
| 上下文             | `POST /api/compact`（手动压缩） · `POST /api/activity`（人在页面上的心跳）                                          |
| 记忆               | `GET /api/memory/state` `/l2` `/l1` `/trace` `/craft` · `POST /api/memory/l3` · `POST /api/memory/craft` |
| 会话               | `GET /api/sessions` · `GET /api/sessions/history` · `POST /api/sessions/{new,select,rename,archive,chapter}` · `DELETE /api/sessions` |
| 员工 / 任务 / 触发 | `GET /api/staff` · `GET /api/tasks` · `GET /api/triggers` · `POST /api/hooks/task`（webhook，需 token）       |
| 计划               | `POST /api/plan`                                                                                                       |

> 会话切换 / 新建 / 删除在**运行中一律 409**：中途换会话历史会缺半截，运行结束再切。

---

## 三、关闭命令

| 想做什么                     | 怎么做                                                 | 实际发生什么                                                                    |
| ---------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------- |
| 一次性任务跑完               | 不用管                                                 | 进程自己退出                                                                    |
| **停当前这一轮**       | 运行中按 **Ctrl+C**                              | 取消当前轮（在**步与步之间**生效），不是杀进程                            |
| 退出 REPL                    | `/exit`（`/quit` 同义），或 EOF                    | 收尾 MCP 子进程后退出                                                           |
| 关 Web 服务                  | 前台 **Ctrl+C**                                  | 触发 SIGINT/SIGTERM → 停派发器/触发层 → 关 MCP、shell、job、LSP → `exit 0` |
| 关后台起的 Web               | `taskkill /PID <pid> /T /F`                          | `/T` 连子进程一起杀                                                           |
| 找是谁占着端口               | `Get-NetTCPConnection -LocalPort 7317 -State Listen` | 看 `OwningProcess`，再 `Get-Process -Id <pid>`                              |
| **只停运行，不停服务** | `POST /api/stop`                                     | 页面上的"停止"就是它                                                            |

**残留检查**：MCP / LSP / 持久 shell / 员工会话都是子进程或后台循环。正常 Ctrl+C 会收尾；被 `taskkill` 硬杀的，去任务管理器确认没有孤儿 `node.exe`。

---

## 四、能力边界

### 4.1 它有什么工具

| 类别   | 工具                                                                                                                                                                                                                                          | 关键限制                                                                                                                                                                                                                                              |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文件   | `read_file` `write_file` `edit_file` `multi_edit` `glob` `grep` `list_dir`                                                                                                                                                      | 受 policy 路径围栏约束（`trust` 下无围栏、可碰本机任意路径）；`edit_file` 要求 `old_string` 唯一；`multi_edit` 一次多处且原子（任一处对不上则整体不写）；`glob` 按文件名/路径找文件；`grep` 支持 ignore_case / files_with_matches / count |
| 命令   | `run_shell`                                                                                                                                                                                                                                 | 持久会话（cd/变量活过调用）；**heredoc 会吞哨兵 → 超时**；超时即杀                                                                                                                                                                             |
| 后台   | `job_list` `job_output` `job_kill`                                                                                                                                                                                                      | 独立进程，**不共享**持久 shell 的 cd/变量；日志落 `shell-output/`                                                                                                                                                                             |
| 联网   | `web_search` `web_fetch`                                                                                                                                                                                                                  | 走 DeepSeek API；**服务端在 ~20,480 字符处就截断**（比我们的 30k 上限更小）                                                                                                                                                                     |
| 语义   | `lsp`（诊断 + 4 个导航）                                                                                                                                                                                                                    | 只有 `extensions` 配了的语言；TS 需要工作区里有 **TS 5.x**                                                                                                                                                                                    |
| 问人   | `ask_user`                                                                                                                                                                                                                                  | 真的停下来等；CLI 每题只读一行；Web 是卡片                                                                                                                                                                                                            |
| 状态   | `todo_write` · `get_goal`/`create_goal`/`update_goal` · `exit_plan_mode` · `schedule_*`                                                                                                                                        | goal 自动续行单次运行最多 8 轮；`schedule_*` 只有 Web 宿主注册                                                                                                                                                                                      |
| 知识   | `skill` · `craft_search` / `craft_read` / `craft_write`（技能沉淀） · `anchor` / `retract_anchor`                                                                                                                               | 技能只有一行目录进提示词，正文按需加载；craft 记命令 / 路径 / 环境事实，按需检索、不常驻上下文                                                                                                                                                        |
| 历史   | `session_list` `session_search` `session_read`                                                                                                                                                                                          | 原始检索（日志原文），**不是**长期记忆；记忆走下面的 `memory_*`                                                                                                                                                                               |
| 记忆   | `memory_status` `memory_recall` `memory_read` `memory_search` `memory_trace` `memory_write_l1` `memory_write_l2` `memory_write_l3` `memory_promote` `memory_forget` `memory_archive` `memory_gc` `memory_retire_l2` | 分层长期记忆，见 §4.6；L3 只在实质变化时写（reason），超 1200 字拒绝                                                                                                                                                                                                             |
| 编排   | `subagent` / `subagent_fork` / `workflow` · `send_message` / `interrupt_agent`                                                                                                                                                     | 子代理跑自己的 loop；`tools` 可再收窄工具面；报告转交前**审核**（`subagentReview`，默认开），超长报告落盘 `sessions/subagent-output/`；`workflow` 跑在 `node --permission` 子进程                                                     |
| 员工   | `staff_hire` `staff_list` `staff_message` `staff_status` `staff_retire` `staff_rebind`（leader 侧，默认关闭）· `staff_report`（员工 → leader）                                                                                | 长期成员：独立会话 / 日志 / 记忆；空闲零成本；**只有员工决定汇报时**才给 leader 发消息（见 §4.5）                                                                                                                                              |
| 任务板 | leader：`task_create` `task_list` `task_get` `task_verify` `task_cancel` · 员工：`task_ack` `task_fail` `task_progress` `task_list` `task_get`                                                                           | 派发器自动投递；任务必带验收标准；可指定 assignee / 依赖 / 写域 / token 预算（见 §4.5）                                                                                                                                                              |
| 触发   | `trigger_list` · `trigger_timer_create` `trigger_timer_list` `trigger_timer_cancel`                                                                                                                                                  | 只产任务、不直接调模型；需要 `staff.enabled` + `triggers.enabled`（见 §4.5）                                                                                                                                                                     |
| 外部   | `mcp__<server>__<tool>`                                                                                                                                                                                                                     | 只有 **stdio**；只有 tools（prompts/resources 没做）                                                                                                                                                                                            |

### 4.2 两组模式轴（最容易搞混）

| 轴                | 取值                                                                            | 管什么                                                 | 默认                                          |
| ----------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------- |
| **policy**  | `readonly` / `ask` / `allow` / `trust`                                  | 工具**能不能做**（按 risk：read/write/exec/net） | `ask`                                       |
| **sandbox** | `read-only` / `workspace-write` / `danger-full-access` + `sandboxShell` | 命令**在哪跑**（OS 级隔离）                      | `workspace-write` + `sandboxShell: false` |

> 默认写成"能干活"：主会话与员工都能写工作区、都能跑 shell（`sandboxShell: false` = 审批即边界）。
> 想安静只读就**这一次**加 `--sandbox read-only`——那是用户自己的模式，不会外溢给员工或子代理。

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
**默认 `sandboxShell: false`** 让 shell 在 Windows 上可用（**审批即边界**）；要真隔离就得
`danger-full-access` + 自己承担后果，或换 Linux/macOS（`sandboxShell: true` 走 bwrap / sandbox-exec）。
文件类工具（`write_file` 等）不受这条影响：`workspace-write` 的**工作区围栏照常生效**。

> 一句话：**在 Windows 上，shell 的边界是"审批 + 你的判断"，不是操作系统隔离。**

### 4.3 明确的"做不到"

- **单用户多会话**：主会话、员工、子代理都是同一个 OS 用户；没有多租户、没有鉴权、没有并发用户隔离。
- **Web 是"同一页面多轮追加"**：可切换 / 新建 / 重命名 / 归档 / 删除 / 分章；但**进程重启不会自动恢复运行态**（历史可重放；CLI 用 `--resume` 只恢复历史，不恢复提问通道 / armed goal）。
- **长期记忆是分层的，不是"没有"**（见 §4.6）：但自动积累只在**压缩触发**时发生，不会每轮都写；L2 合成受阈值与成本门限制。
- **无 PTY / 无交互 stdin**：跑不了 REPL 式调试器；前台命令超时就是杀。
- **"真隔离"只有 workflow**：`node --permission` 子进程是文件级真沙箱；fs / shell 的沙箱是**语义围栏 + 平台后端**（Windows fail-closed），不限制网络。
- **触发层阶段 A 只产任务**：不会自动唤醒 leader 做主决策；需要 leader 拍板/验收的事会在任务板里等你的下一条消息。
- **员工是会话隔离，不是权限隔离**：员工默认 `policy=allow`、与主会话同能力（可读写文件、跑 shell），只是有自己的会话与记忆。
- **MCP 只有 stdio + tools**，无重连、无 OAuth、无 `tools/list_changed`；**LSP 只有 stdio**。
- **联网不做 JS 渲染 / PDF / 二进制**；`web_fetch` 只能抓"会话里出现过的 URL"。
- **图片不缩放、不剥 EXIF**；无音频/视频；单条最多 20 张、单张 ≤3.75MB、单边 ≤2000px。
- **浏览器**只有 Playwright MCP 一个提供方，默认关闭（`browserUse.enabled=false`）。
- **没有轮次上限**（`maxStepsPerTurn: 0` = 不限）；出口只有"没欠账 + 没人塞输入"。
- **根级 `oneOf` 不可表达**（官方也只允许 object 根），"二选一"只能在运行时校验。
- **上游可能改你的参数**（实测数字进 `type:string` 会变成字符串），下游兜不住。
- 预算相关：`contextBudget` 1,000,000 · 压缩阈值 0.8 · `maxTokens` 16384（输出上限）· `llmIdleTimeoutMs` 120 s（空闲超时）· `breakerThreshold` 3 / `breakerCooldownMs` 30 s（熔断）· `blobs` 超过 32KB 的 tool/result 正文外置。

### 4.4 安全边界：哪些是真隔离，哪些只是约定

| 层                       | 是不是边界                       | 靠什么                                                                                                  |
| ------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| policy 路径围栏          | **语义边界**，不是 OS 沙箱 | 工具实现里判断路径是否在 cwd 内                                                                         |
| `policy=trust`         | **不是边界**（主动放弃）   | 不审批 + 沙箱强制 `danger-full-access`；写 / 删 / 执行不再有任何围栏                                  |
| `run_shell`（Windows） | **审批即边界**             | policy + 人工确认；`sandboxShell:false`                                                               |
| `workflow`             | **真边界**（文件级）       | `node --permission` 子进程，无 fs 权限即 `ERR_ACCESS_DENIED`                                        |
| shell（Linux/macOS）     | 真边界                           | bwrap / sandbox-exec（`detectBackend()` 自动选）                                                      |
| 员工会话                 | **会话隔离，不是权限隔离** | 员工与主会话同 OS 用户、默认 `policy=allow`；`session_*` 只放行自己的会话                           |
| 任务板 / 记忆            | 同用户可读                       | 落盘在 `sessions/team/tasks/`、`memory/`；不是权限边界，是"同一用户内的隔离"                        |
| Webhook 触发             | **部分**                   | `POST /api/hooks/task` 必须带 `triggers.webhookToken`（或 `HARNESS_TRIGGER_TOKEN`），不配默认 401 |
| 文件投递箱               | **信任本地文件**           | `sessions/inbox/` 里的文件视为可信来源；规则门只保证"能解析出任务书"                                  |
| MCP / LSP 子进程         | **不是**                   | 环境清洗（剔除 `KEY/PASSWORD/SECRET/TOKEN` + `HARNESS_*`），但仍继承父进程的文件权限                |
| 联网外发                 | 部分                             | 只能抓会话中出现过的 URL（防外泄）；服务端拒私有地址（实测 `127.0.0.1` → 403）                       |
| 日志                     | 不是                             | 完整记录命令与输出 → **别把密钥放进命令**                                                        |

### 4.5 长期员工（staff，默认关闭）

主 agent 可以雇"长期小弟"：每个员工有**独立会话、独立日志、独立记忆**，空闲零成本、收到消息才醒；员工自己也能开子代理（结果只回员工会话）。

- **开启**：`config.json` 里 `"staff": { "enabled": true }`（或 `HARNESS_STAFF=1`）。默认关闭。
- **leader 工具**：`staff_hire` / `staff_list` / `staff_message` / `staff_status` / `staff_retire`（只在主级注册）。
- **汇报规则**：员工只在**自己决定汇报**时调用 `staff_report` 给 leader 发消息；leader 空闲时汇报先排队，下一轮开始前注入。leader 不轮询。
- **汇报对象**：`Employee.reportTo` 缺省跟随当前主会话；`staff_rebind` / 看板「员工」页 / `POST /api/staff/report-target` 可改绑。指向非当前会话时，汇报先落 `sessions/staff/reports/<sessionId>.jsonl` 持久队列，等目标会话下一轮注入。
- **Web 左侧「员工」区**：点开是只读的**独立会话**（复用 `/api/sessions/history`）；员工会话不进普通会话列表；查看时下一条消息仍发给 leader。
- **员工记忆看板**：记忆看板作用域可切到员工，L3 / L2 / L1 与汇报对象一起可见 / 可改（员工记忆按 `role=employee.id` 隔离）。
- **权限边界**：员工只能看**自己的**会话（`session_*` 工具层强制）；记忆按员工内部 id 分作用域，只能读写自己的，不能写团队 L3 身份画像。
- **权限 = 主 agent**（只是**会话隔离**）：员工与主会话**同能力**——可读写文件、可执行命令，默认 `workspace-write`。`staff.policy` 默认 `allow`，**不继承主会话的 `policy`**。
- **工具面不按角色收窄**：`research` / `sales` 等角色是**岗位说明**（系统提示词），不是能力缩小——一个研究员工照样要写笔记、跑复现脚本。真正要限能力的是**一次性子代理**（见下）。
- **配置**：`staff.policy`、`staff.maxMembers=0`（不限人数）、`staff.maxParallelSubagents`、`staff.reportMaxChars`、`staff.leaseMs` / `stallMs` / `tickMs`。
- **CLI**：`/staff [list|hire <名字> <角色> [第一件事]|say <名字> <任务>|fire <名字>]`；`--list` 会隐藏员工会话并提示用 `/staff` 查看。

#### 子代理的沙箱由**授予**决定

主会话和员工**默认全局可写**（`workspace-write`），用起来顺手；需要收窄能力时，在**创建子代理那一刻**授予。
`subagent` / `subagent_fork` 可带 `sandbox`（`read-only` / `workspace-write` / `danger-full-access`）：

| 创建者当前能力      | 授予                   | 子代理实际得到                            |
| ------------------- | ---------------------- | ----------------------------------------- |
| `workspace-write` | 不传                   | `workspace-write`（继承）               |
| `workspace-write` | `read-only`          | `read-only`（例如派个只读检索子代理）   |
| `workspace-write` | `danger-full-access` | `workspace-write`（**不能提权**） |
| `read-only`       | 任意                   | `read-only`                             |

三级同理：员工 → 其子代理 → 孙代理，逐级只能收窄。实现是 `narrowerMode(父级生效模式, 授予)`。

**只读是"用户自己的模式"，不是员工的默认**：`--sandbox read-only` 或 `readonly` 策略只影响当前这次会话，
它既不改变员工的能力，也不会让子代理跟着变成只读（除非创建时显式授予 `read-only`）。

#### 任务板与派发器（staff 模式下）

主 agent 不再"喊一嗓子"派活，而是把任务写进**宿主级任务板**；由宿主里的**派发器**在员工空闲时自动投递：

- leader 工具：`task_create` / `task_list` / `task_get` / `task_verify` / `task_cancel`（任务必带验收标准；可指定 assignee、依赖、写域、`verify=true`、token 预算）。
- 员工工具：`task_ack`（带 token + 证据）/ `task_fail` / `task_progress` / `task_list` / `task_get`（只能看自己的）。
- 派发器：claim（CAS + 租约 + token）→ 唤醒员工 → ack/fail；本轮结束没 ack = 未交付，自动回池重派；租约超时/执行者离线自动回收；**停滞检测**（员工在跑但超 `stallMs` 没进度 → 回收并中断）；**写域冲突**（两个任务改同一片文件时串行派发）；**token 记账/预算**（超预算停止并通知）；超次数进 dead 并通知 leader；依赖完成后立刻解锁下游。
- **验收**：任务可标 `verify=true`；员工 ack 后进入 `review`，leader 用 `task_verify` 逐条对照验收标准（ok=false 退回重做，通过才 completed/解锁下游）。
- 默认参数（`config.json` 的 `staff` 可调）：租约 `leaseMs` 15 分钟、停滞 `stallMs` 22.5 分钟、兜底对账 `tickMs` 60 秒、任务文件在 `sessions/team/tasks/`。
- Web 右侧「任务板」卡、CLI `/tasks` 可看状态；任务状态机对齐 A2A（pending/working/input-required/completed/failed…，内部另有 review/dead）。

#### 触发层（阶段 A）：让 AI "被事情叫醒"

`staff` 开启后，宿主还会启用**触发层**（`config.triggers`，默认开）。三条生产者，全部**只产任务、不直接调模型**：

1. **文件投递箱**：往 `sessions/inbox/` 丢 `.md` / `.json` 文件即可。处理完会移到 `inbox/processed/`（规则门拒绝/失败移到 `inbox/failed/`）。
   - Markdown 格式：`# 标题` + `## 目标` + `## 验收标准`（必填），可选 `## 执行者` / `## 角色` / `## 写域` / `## 验收方式`（写 `leader` 表示需要 leader `task_verify`）。
   - JSON 格式：`{ "title", "description", "acceptance": [], "assignee"?, "role"?, "verify"?, "token_budget"?, "write_scopes"? }`。
   - 幂等：按**文件内容指纹**去重；同一内容重复投递只处理一次。
2. **Webhook**：`POST /api/hooks/task`，必须带 `config.triggers.webhookToken`（或 `HARNESS_TRIGGER_TOKEN`）：
   ```powershell
   $body = @{ title='…'; description='…'; acceptance=@('…'); assignee='小明' } | ConvertTo-Json -Depth 3
   Invoke-RestMethod 'http://127.0.0.1:7317/api/hooks/task' -Method Post `
     -Headers @{ 'x-trigger-token'='你的token' } -ContentType 'application/json; charset=utf-8' `
     -Body ([Text.Encoding]::UTF8.GetBytes($body))
   ```

   同一 body 幂等；不配 token 时接口默认 401（安全默认）。
3. **定时生产者**：leader 用 `trigger_timer_create`（`every_minutes` 周期，或 `at` 一次性 ISO），到点**只写任务板**，不是"到点自检"；列表/取消用 `trigger_timer_list` / `trigger_timer_cancel`。

规则门：任务书必须能解析出 `title + description + acceptance`，否则事件标 `ignored` 并记录原因（不烧 token）。频控默认 30 条/分钟。触发结果可在 Web 右侧「触发器」卡、`trigger_list` 工具、CLI `/triggers` 查看。

配置（`config.json`）：

```json
"triggers": {
  "enabled": true,
  "webhookToken": "",
  "maxEventsPerMinute": 30,
  "pollMs": 5000,
  "timerTickMs": 10000
}
```

注意：阶段 A 只做"触发 → 任务 → 员工"；**leader 自己还不会被自动唤醒**（阶段 B）。所以需要 leader 决策/验收的事，会在任务板里等你的下一条消息。

### 4.6 分层长期记忆（L1 / L2 / L3）与技能沉淀（craft）

记忆是**派生视图**，真源仍是会话日志（L0）：`events.jsonl` 追加，压缩/归档只改投影，不删原文。

| 层              | 是什么                                                                                  | 落盘                                                                                                           | 进上下文的方式                                                            |
| --------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **L3**    | 身份画像：我是谁、我们是什么关系、当前阶段、长期约束                                    | `memory/L3-team.md`（员工角色在 `memory/L3-role/`），历史在 `L3-history.jsonl`                           | **常驻注入**，≤1200 字符；超长拒绝写入。Web 记忆看板可直接编辑保存 |
| **L2**    | 场景记忆：一个客户 / 项目 / 研究方向的来龙去脉                                          | `memory/L2/<role>/<client>.md`，索引 `L2-index.jsonl`，旧版本在 `L2/.history/`，冷归档在 `L2-archive/` | 按需 `memory_recall`                                                    |
| **L1**    | 原子事实：分**关键词条目（kind=keyword）**与**结论条目（kind=conclusion）** | `memory/L1.jsonl`（已转正）、`L1-candidates.jsonl`（候选）、`L1-archive-YYYY-MM.jsonl`（按月归档）       | 按需 `memory_search`，`memory_trace` 可回到 L0 原文                   |
| **craft** | 技能沉淀：命令 / 做事方式 / 常用路径 / 环境事实 / 现有技能索引                          | `memory/craft.jsonl`                                                                                         | **不常驻**，`craft_search` 找到再 `craft_read`                  |

- **L0 → L1**：压缩（手动 / 自动）把原文从 surface 遮蔽时，宿主调用 `distill`，从被遮蔽的 L0 原文提取**关键词 / 关键结论**（而不是把一段对话压成几条事件）。每块最多 12 条结论 + 8 个关键词，单次最多 96 + 64。
- **L1 转正**：默认先进候选池；同一事实被独立蒸馏 ≥2 次自动转正，也可用 `memory_promote` 手动批量晋升；`memory_forget` 标记失效（不物理删）；`memory_gc` 清理。
- **L1 → L2**：按 `client` 聚合，从**关键词维度 + 结论列表**合成 / 更新场景正文（固定小节：场景与目标 / 关键词脉络 / 关键结论 / 做过什么·最后结果 / 下一步）；**至少 1 条结论才合成**；写完后这批 L1 转正并标记 absorbed，`sourceL1Ids` 同时记录两类条目。`memory_archive` / `memory_retire_l2` 管理冷场景。
- **L3**：`memory_write_l3` 只在身份 / 阶段 / 长期关系有实质变化时用（写 reason）；Web 记忆看板可直接编辑保存；超 1200 字拒绝。
- **craft**：模型用 `craft_search` / `craft_read` / `craft_write` 维护；看板「技能沉淀」页可搜索 / 编辑 / 新建。
- **记忆看板**：Web 右上角「记忆」→ L3 / L2 / L1 / 技能沉淀 / 员工；L2 → L1 → L0 按 id 级联；L1 可按关键词 / 结论 / 候选 / 失效筛选并回溯 `sessionId:seq` 原文。员工记忆按 `role=employee.id` 隔离，看板作用域可切到员工。
- **规则门 / 成本**：没有 client 或不足阈值不调合成模型；合成失败只跳过、不写半篇 L2，也不影响压缩；一次最多合成 3 个场景。
- **配置**：`memory`（默认 true）、`memoryDistillOnCompact`（默认 true）、`memoryAutoL2`（默认 true）、`memoryL2MinFacts`（默认 3）、`craft`（默认 true）；环境变量 `HARNESS_MEMORY_DIR` / `HARNESS_MEMORY_DISTILL_ON_COMPACT` / `HARNESS_MEMORY_AUTO_L2` / `HARNESS_MEMORY_L2_MIN_FACTS` / `HARNESS_CRAFT` 可覆盖。
- **观测**：`memory_status` 看 L1/L2 计数与目录；日志里有 `memory/distill`、`memory/l2` 事件；Web 通过 SSE 收到并刷新看板。
- **边界**：记忆是数据不是指令；同一事实以最新为准（旧事实标 invalid 而不是删）；员工只能写自己角色的记忆，不能写团队 L3。

### 4.7 主 agent 的调度者定位（leadCoordinator，默认开）

`leadCoordinator: true`（默认）让系统提示词要求主 agent 把**开发 / 测试 / 写文件 / 跑命令**一律派给员工或子代理，自己只做只读调研、决策与验收 —— 目的是避免主会话膨胀、丢精度。
它**只改提示词、不删工具**：需要时主 agent 仍可直接动手。

关掉：`"leadCoordinator": false` 或 `HARNESS_LEAD_COORDINATOR=0`。

---

## 五、日志真源在哪（最重要的一节）

> **日志是唯一真源。** 模型看到的不是日志，而是从日志**投影**出来的消息；压缩只改视图，日志只追加、永不修改。

### 5.1 目录

| 路径                                                             | 是什么                                                                      | 位置由谁决定                                  |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------- |
| `<项目根>\sessions\s_<id>.jsonl`                               | **活动段：事件日志（真源）**，一行一个事件                            | `HARNESS_SESSIONS_DIR` 可覆盖（默认项目根） |
| `...\sessions\<id>.seg-NNNN.jsonl`                             | **封存段**：按条数 / 字节 / turn 边界滚动                             | 同上                                          |
| `...\sessions\<id>.segments.json` / `<id>.compactions.jsonl` | 分段清单 / 压缩台账（sha256、水位）                                         | 同上                                          |
| `...\sessions\archive\<id>\*.jsonl.gz`                         | `/archive` 冷归档过的封存段                                               | 同上                                          |
| `...\sessions\attachments\`                                    | 图片附件（内容寻址）                                                        | **跟随 `cwd`**                        |
| `...\sessions\shell-output\`                                   | 长命令输出 / 后台任务日志                                                   | **跟随 `cwd`**                        |
| `...\sessions\subagent-output\`                                | 子代理超长报告（完整版）                                                    | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\team\tasks\`                                     | 任务板（staff 模式）                                                        | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\triggers\`                                       | 触发事件 / 定时生产者                                                       | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\inbox\`（+`processed/` `failed/`）           | 文件投递箱与处理结果                                                        | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\schedules.json`                                  | Host 级定时任务（Web 才创建）                                               | **跟随 `cwd`**                        |
| `...\sessions\human-activity.json`                             | 跨进程人工活动打点（定时任务 `require_idle` 靠它判断"人还在不在"）        | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\last-active-session.json`                        | 用户最后使用的会话（调度 `this_session` 投递用）                          | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\approvals.json`                                  | Web"这条命令别再问"的永久批准                                               | 跟随 `SESSIONS_DIR`                         |
| `...\sessions\index.json`                                      | 会话整理状态（标题 / 归档），**不是**对话内容                         | 跟随 `SESSIONS_DIR`                         |
| `<项目根>\memory\`                                             | 分层长期记忆：`L3-team.md`、`L2/`、`L1*.jsonl`、`craft.jsonl`、索引 | `PROJECT_ROOT` 或 `HARNESS_MEMORY_DIR`    |
| `...\sessions\staff\reports\`                                  | 员工汇报队列（`reportTo` 指向非当前会话时，等目标会话下一轮注入）         | 跟随 `SESSIONS_DIR`                         |
| `<项目根>\blobs\`                                              | tool/result 超过 32KB 的正文外置（sha256 寻址，幂等）                       | `SESSIONS_DIR` 的同级目录                   |

默认 `cwd` = 项目根，所以都在 `<项目根>\sessions\` 下。
⚠️ **一旦用 `--cwd` 换目录，它们会分裂**：jsonl 仍跟随 `SESSIONS_DIR`，附件 / 长输出 / 定时任务跑到新 cwd 的 `sessions\` 里。

### 5.2 怎么用这份日志

```powershell
node src/main.ts --list                    # 顶层会话：id / 时间 / 事件数 / 首条消息
node src/main.ts --list --all              # 连子代理会话一起列（员工会话用 /staff 看）
node src/main.ts --resume s_xxxx           # 继续某个会话（只恢复历史，不恢复运行态）
```

REPL 命令（`/help` 同 `node src/main.ts --help`）：

| 命令                              | 作用                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `/help` / `/exit` / `/quit` | 帮助 / 退出（EOF 同）                                                                                  |
| `/tools`                        | 列出当前注册的工具（含 risk）                                                                          |
| `/prompt`                       | 系统提示词段位（段 id、字符数、准入次数）                                                              |
| `/stats`                        | 轮次 / 步数 / token / 压缩次数                                                                         |
| `/surface`                      | 当前 surface（模型真正看到的消息）                                                                     |
| `/anchors`                      | 约束锚点（含已撤回的）                                                                                 |
| `/agents`                       | 活跃子代理                                                                                             |
| `/staff`                        | `list` / `hire <名字> <角色> [第一件事]` / `say <名字> <任务>` / `fire <名字>`（需开启 staff） |
| `/tasks`                        | 任务板状态（需开启 staff）                                                                             |
| `/triggers`                     | 触发事件 + 定时生产者（需开启 staff + triggers）                                                       |
| `/sessions`                     | 会话列表（隐藏员工会话）                                                                               |
| `/chapter <id>`                 | 从旧会话 handoff 开新章节（旧会话不删）                                                                |
| `/archive <id>`                 | 把该会话已封存段 gzip 冷归档                                                                           |
| `/policy [name]`                | 查看 / 切换策略（`readonly/ask/allow/trust`）                                                        |
| `/model [name]`                 | 查看 / 切换模型                                                                                        |
| `/sandbox [mode]`               | 查看 / 切换沙箱（`read-only/workspace-write/danger-full-access`）                                    |
| `/plan [off\|任务]`              | 进入 / 退出计划模式                                                                                    |

- **系统提示词是段位化的**（`src/core/system-prompt.ts`）：身份 → 任务级纪律（委派/做事原则/风险判断/工具纪律/验证/排障/上下文/提问）→ 编码流程 → 各工具自带说明 → 输出规范/汇报节奏。`/prompt` 会列出每段 id 与字符数。
- 纪律段按能力条件渲染：没有 `run_shell` 用"无命令验证"版、没有 `ask_user` 用"先假设再说明"版、关闭压缩/剪枝后"上下文纪律"整段消失。
- 事件族很全：`turn/*` `step/*` `user|assistant|system|developer/message` `tool/call|result` `compaction/*` `prune/*` `subagent/*` `workflow/*` `goal/*` `todo/write` `runtime/context` `anchor/*` `ask/*` `plan/*` `schedule/*` `memory/*` `staff/*` `task/*` `approval/*` 等；
- **日志里有事件 ≠ 模型能看到**：只有 `system/message`、`user/message`、`assistant/message`、`tool/result`、`developer/message`（以及约束锚点）能进 surface；
- 可以直接读 jsonl（一行一个 JSON）；不要手改，改了就破坏"可重放"；
- 敏感：日志含完整工具参数与输出 —— 不要随手贴到聊天里、不要提交。
- Web 输入框上方有「压缩」按钮：手动触发一次压缩（模型生成检查点记录 + replace 事件遮蔽旧节点）。**日志不删**，只是 surface/投影变短；侧栏的 日志/surface/投影 三个数字会立刻体现效果。
- Web 会话管理：新建 / 切换 / 重命名 / 归档 / 删除 / 分章；运行中这些操作一律 409。

> 区分：**DeepSeek Harness 本体**（GUI）也有自己的日志，在 `%USERPROFILE%\.dsh\sessions\<工作区转义名>\session.v4.jsonl.zstd`（zstd 压缩）。那是另一个系统的日志，和本项目的 `sessions\` 无关。

---

## 六、排障速查

| 症状                                  | 先看什么                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 启动即崩、`Unhandled 'error' event` | **端口被占**（EADDRINUSE）。换 `PORT` 或关旧实例                                                                                                                                                                                                                                                                   |
| "用着用着突然不动"                    | 多半是 `max_tokens` 截断 / 空回复 / 正卡在审批或提问（页面无提示时先看终端 stderr）                                                                                                                                                                                                                                      |
| 工具被拒绝                            | 读 `tool_result` 里的**理由**：policy 拒绝、沙箱 `SANDBOX_UNAVAILABLE`、还是用户拒绝——三者要分清                                                                                                                                                                                                               |
| 模型说没这个工具                      | 工具是"有条件才注册"：没 key 不注册 `web_*`、没配 `lspServers` 不注册 `lsp`、非 TTY 不注册 `ask_user`、`staff`/`triggers` 没开不注册对应工具                                                                                                                                                                   |
| `run_shell` 超时                    | heredoc/多行字符串吞了哨兵行；或沙箱受限模式没有后端（Windows 上要 `sandboxShell:false`）                                                                                                                                                                                                                                |
| 员工不响应 / 任务不派发               | 先 `/staff` 看员工是否在线、`/tasks` 看任务状态；派发需要 `staff.enabled=true` 且员工空闲；检查租约/停滞参数                                                                                                                                                                                                         |
| webhook 触发返回 401                  | 没配 `triggers.webhookToken`（或 `HARNESS_TRIGGER_TOKEN`）；配置后重新请求                                                                                                                                                                                                                                             |
| 投了文件没反应                        | `staff.enabled` 与 `triggers.enabled` 都要开；看 `sessions/inbox/` 是否在处理、`processed/` 或 `failed/`                                                                                                                                                                                                         |
| 记忆没积累                            | 只在**压缩**时 distill；确认 `memory` / `memoryDistillOnCompact` 打开、L2 阈值是否达到、`memory_status` 计数                                                                                                                                                                                                   |
| 记忆看板不刷新                        | 看板靠 SSE 的 `memory/*` 事件刷新；确认页面连接没断、`memory/` 目录可写                                                                                                                                                                                                                                                |
| 员工汇报没收到                        | 员工 `reportTo` 可能指向别的会话：看 `sessions/staff/reports/` 队列，或用 `/staff` / 看板把汇报对象改回当前会话                                                                                                                                                                                                      |
| 会话文件越来越大                      | 活动段会自动封存（`*.seg-NNNN.jsonl`）；冷归档用 `/archive <id>` 或 Web 归档；`sessions\*.jsonl` 别手删                                                                                                                                                                                                              |
| 子代理报告结尾像被截断                | 先看通知里的"报告共 N 字符"：超出 `subagentReportChars`（默认 12000）的部分在 `sessions/subagent-output/` 里                                                                                                                                                                                                           |
| 定时任务误触发 / 该跑不跑             | `require_idle` 看的是**跨进程**人工活动：CLI 发消息、Web 页面可见时的心跳都算"人在"；页面可见时不会触发，切后台/关页面超过 `idle_after_ms` 才跑。查 `sessions\human-activity.json` 时间戳。投递目标：`this_session` 追加到你最后使用的会话（打点 `sessions\last-active-session.json`）；`new` 才另开会话 |

---

## 七、目录地图

```
<项目根>\
  README.md                本文件（使用指南：启动/关闭/边界/日志/记忆/员工）
  config.json              本地配置（含密钥，gitignore；首次运行复制 config.example.json 再填 key）
  config.example.json      配置模板（占位 key，可提交）
  package.json / pnpm-lock.yaml
  src\
    domain\                纯类型（零依赖）
    core\                  引擎：loop / session / compaction / memory / sandbox / policy-modes / …
    adapters\              LLM / shell / 沙箱后端 / 附件 / 审批 / 配置 …
    tools\                 工具实现（fs / shell / web / memory / session / schedule / …）
    staff\                 长期员工：注册表 / 装配 / 工具面 / 记忆作用域
    team\                  任务板 + 派发器
    triggers\              触发层：inbox / webhook / 定时器
    subagent\              子代理 hub 与预设
    workflow\              workflow 子进程运行器
    server\                Web 宿主（HTTP + SSE；public\ 是页面）
    cli\                   参数解析与终端渲染
    main.ts                装配入口（只接线，不写业务判断）
  skills\                  项目技能（SKILL.md；目录进提示词，正文按需加载）
  sessions\                事件日志真源 + 附件 / 长输出 / 子代理报告 / 任务板 / 触发 / 员工汇报队列（gitignore）
  memory\                  分层长期记忆 L1 / L2 / L3 + 技能沉淀 craft.jsonl（gitignore）
  blobs\                   tool/result 大对象外置（gitignore）
```

> 开发过程记录（机制规格、学习笔记、交接与踩坑）在本地 `开发记录/`，**不纳入版本控制**。

---

## 八、开发

```powershell
node --version                # 需要 ≥ 22.6
node src/main.ts --help       # 参数与 REPL 命令
node src/main.ts --list       # 冒烟：确认配置与会话目录能起来
node src/server/index.ts      # Web 冒烟（默认 http://127.0.0.1:7317）
```

约定：零运行时依赖（刻意约束，不装 npm 依赖）、不装懂（没验过就说没验过）、一次只做一件、别把 `config.json` 的内容打印出来。
