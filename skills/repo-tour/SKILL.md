---
name: repo-tour
description: 想快速摸清这个仓库的结构、入口、验证与关键机制时用；先看文档再定位代码，不要一上来读大文件
---

# 仓库导览（myprototype）

从零写的 agent harness：零运行时依赖，`node` 直接跑 TS。**事件日志是唯一真源，surface 是投影**；
在此之上叠了：分层长期记忆 L1/L2/L3、长期员工 staff、任务板 team、触发层 triggers、子代理/工作流、Web 宿主。

## 1. 先看文档，再定位代码

| 文件 | 看什么 |
|---|---|
| `README.md` | **使用指南**：启动/关闭、policy × sandbox、能力边界、日志/记忆/员工/触发 |
| `src/main.ts` | **装配入口**：所有子系统在这里接线（不写业务判断） |
| `src/adapters/config.ts` | 所有开关与默认值（`Config` 接口 + 默认块 + `HARNESS_*`） |

> 机制规格、学习笔记、交接与踩坑在本地 `开发记录/`（不随仓库上传）。

## 2. 代码分层（依赖只能单向向下）

```
domain（纯类型，零依赖）
  → core（引擎：loop / session / compaction / memory / sandbox / policy-modes / …）
  → adapters / tools / staff / team / triggers / subagent / workflow / server
  → cli → main
```

关键落点：

- **循环本体**：`src/core/loop.ts`（turn/step 状态机，**没有意图识别**）
- **日志 / 投影**：`src/core/session.ts`（事件只追加；surface 是 `number[]`）；
  分段与冷归档在 `src/core/session-storage.ts`
- **记忆**：`src/core/memory.ts`（L1/L2/L3 存储）+ `memory-distill.ts`（压缩时蒸馏）
  + `src/tools/memory.ts`（模型侧工具面）；技能沉淀在 `src/core/craft.ts` + `src/tools/craft.ts`
  （落 `memory/craft.jsonl`，按需检索、不常驻上下文）
- **员工**：`src/staff/`（`runtime.ts` 注册表与生命周期、`assemble.ts` 员工会话装配、
  `tools.ts` leader 工具、`reports.ts` 员工汇报持久队列 `sessions/staff/reports/`）
- **任务板**：`src/team/`（`task-store.ts` 状态机、`dispatcher.ts` 派发器、`task-tools.ts` 工具）
- **触发层**：`src/triggers/`（`service.ts` inbox/watch + webhook + 定时器）
- **工具边界**：`src/tools/index.ts` 的 `ToolRegistry.execute()`（**唯一执行口**）
- **Web**：`src/server/index.ts`（只消费事件流，不改循环；页面在 `src/server/public/`）；
  记忆看板接口在 `src/server/memory-api.ts`

## 3. 改造时最容易踩的

- **加工具** = 实现 `Tool` + 注册进 registry（`src/tools/index.ts` 或 `main.ts` 的 `registry.add`）；
  循环不用改。工具自带说明写在 `promptSection`。
- **加开关** = `src/adapters/config.ts` 三处：`Config` 字段、默认值块、`HARNESS_*` 环境变量。
- **加数据目录** = 路径常量集中看 `src/core/paths.ts` 和各模块；**同步更新 `.gitignore`**（`sessions/`、`memory/`、`blobs/` 等）。
- **系统提示词**按段位装配：`src/core/system-prompt.ts`；纪律段按能力条件渲染。

## 4. 验证怎么做

```powershell
node src/main.ts --help        # 参数与 REPL 命令
node src/main.ts --list        # 冒烟：配置与会话目录能起来
node src/server/index.ts       # Web 冒烟 → http://127.0.0.1:7317
```

真跑要花 API 钱：先看文件头注释，小步验证，别一上来跑大任务。

## 5. 别做的事

- 别引入 npm 依赖（零依赖是刻意约束）。
- 别在没验证的情况下说"改好了"。
- 别把 `config.json` 的内容打印出来。
- 别手改 `sessions/*.jsonl`（改了破坏"可重放"）。
