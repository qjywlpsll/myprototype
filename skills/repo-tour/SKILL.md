---
name: repo-tour
description: 想快速摸清这个仓库的结构、入口、验证与关键机制时用；先看文档再定位代码，不要一上来读大文件
---

# 仓库导览（myprototype）

这个仓库是一个从零写的 agent harness（零运行时依赖，`node` 直接跑 TS）。按下面的顺序看，比随机 grep 快得多。

## 1. 先看使用指南，再定位代码

| 文件 | 看什么 |
|---|---|
| `README.md` | **使用指南**：怎么启动/关闭、两组模式轴（policy / sandbox）、能力边界、日志真源在哪 |
| `src/` | 机制在代码里；分层见下一节 |

> 机制规格、学习笔记、交接与踩坑记录在本地 `开发记录/`（不随仓库上传）。如果你能读到它，先看 `开发记录/README-机制规格（原）.md`。

## 2. 代码分层（依赖只能单向向下）

```
domain（纯类型，零依赖） → core（引擎） → adapters / tools / subagent / workflow / server → cli → main
```

- 循环本体：`src/core/loop.ts`（turn/step 状态机，**没有意图识别**）
- 日志/投影：`src/core/session.ts`（事件只追加；surface 是 `number[]`）
- 工具边界：`src/tools/index.ts` 的 `ToolRegistry.execute()`（**唯一执行口**）
- 装配：`src/main.ts`（只接线，不写业务判断）

## 3. 验证怎么做

```powershell
node src/main.ts --list           # 冒烟：确认仓储与配置能起来
```

## 4. 别做的事

- 别引入 npm 依赖（零依赖是刻意约束）。
- 别在没验证的情况下说"改好了"。
- 别把 `config.json` 的内容打印出来。
