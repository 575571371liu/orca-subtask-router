# Subtask Router

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**Subtask Router** 是面向 [Orca](https://github.com) 的子任务档位路由插件（`trusted-worker`）。它可以按项目可视化配置子任务档位、关键词/正则硬规则、模型余量保底与任意自定义第三方 CLI（如 `my-cli` / `codex-custom`），让主聊天在派发子任务时“物尽其用”，在不改动原生 Agent 槽位的前提下实现稳定、可观测、可复盘的路由分发。

## 核心亮点

- **按项目多档位路由**：默认提供通用内置 Agent 档位（`default` / `review` / `fast` / `deep`，绑定 `codex` / `antigravity`），支持全局默认配置与项目独立配置（继承/覆盖自由切换），按 `临时锁定 > 硬规则 > 语义档位 / 额度清仓 > 默认回落` 的确定性优先级决策。
- **模型实时余量与保底红线**：读取本机 `orca account list --json` 额度池，自动识别各窗口剩余额度与重置时间；当目标档位低于保底红线（默认 10%）时，沿能力阶梯自动降级迁移并避免环路。
- **额度清仓重置模式**：在额度重置前开启临时清仓（仅接管默认/自定义档，或接管除硬规则外全部任务），到期自动恢复，避免浪费即将过期的额度。
- **通用自定义 CLI 运行器**：默认运行器列表为空，可在面板「运行器」页按需新增任意第三方 CLI（如 `my-cli` / `codex-custom`），支持 `terminal-orchestration`（独立终端复用）与 `exec`（非交互执行）双模式，并内置 `ORCA_SUBTASK_DEPTH` 防递归深度护栏。
- **派发验收闭环与教训反哺**：自动归档派发记录到 `history.jsonl`，支持对每次派发标记 `pass` / `rework` / `escalated` 并记录原因；`orca-subtask profiles` 会展示近期教训，辅助主聊天下次更合理选档。
- **升级保活**：插件经 `orca plugin update` 更新到新版本目录后，Worker 启动时自动检测已安装的 `~/.local/bin/orca-subtask` wrapper 并平滑更新指向新版路径与 `SKILL.md`。

## 安装与升级

### 1. 从 GitHub 一键安装（推荐）

```sh
orca plugin install <owner>/subtask-router
```

升级到最新版本：

```sh
orca plugin update subtask-router
```

### 2. 开发模式加载

```sh
orca plugin dev load /path/to/subtask-router --approve
```

### 3. 一键接入 CLI 与 Skill

安装并启用插件后，打开右侧栏 **「子任务路由」** 面板，进入 **「运行器」** 标签页点击 **「一键安装 / 同步」**，即可安装：

- `~/.local/bin/orca-subtask`（CLI wrapper）
- `~/.agents/skills/subtask-router/SKILL.md`（主聊天派发规范，并按需同步至已存在的 `.gemini` / `.codex` skill 目录）

## `orca-subtask` CLI 常用命令

```sh
# 查看当前项目可用档位、锁定状态与近期教训
orca-subtask profiles [--cwd <path>] [--project <id>] [--verbose] [--json]

# 预演路由命中（不启动 worker）
orca-subtask route --title "补充单元测试" --spec "给用户模块补边界测试" [--profile review] [--json]

# 派发子任务（短任务用 --spec，长任务用 --spec-file <path|->）
orca-subtask dispatch \
  --profile review \
  --title "审查配置导出" \
  --worktree current \
  --spec "检查 JSON 配置导出边界与单测覆盖" \
  [--keep-open] [--dry-run] [--json]

# 验收反馈回填
orca-subtask feedback --dispatch <dispatchId> --grade <pass|rework|escalated> --note "简短原因"
```

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `ORCA_SUBTASK_ROUTER_DIR` | 覆盖配置与历史数据目录（默认 `~/.orca/subtask-router`） |
| `ORCA_SUBTASK_MAX_DEPTH` | 最大嵌套派发深度（默认 `2`） |

## 目录结构

```text
subtask-router/
├── orca-plugin.json        # Orca manifest v2 插件清单
├── LICENSE                 # MIT 许可证
├── src/
│   ├── defaults.mjs        # 可移植默认配置工厂与额度计算（纯 JS，Worker/CLI 共用）
│   ├── types.ts            # TypeScript 类型定义
│   ├── protocol.ts         # Worker <-> Panel 通信协议
│   ├── router.ts           # 确定性路由引擎与命令拼装
│   ├── store.ts            # 本地配置/历史持久化与升级保活同步
│   ├── worker.ts           # Orca trusted-worker 入口
│   ├── panel.html          # 右侧栏零外部依赖可视化面板
│   ├── router.test.ts      # 路由引擎单元测试
│   ├── worker.test.ts      # Worker 与存储单元测试
│   └── panel.test.ts       # 面板语法、升级保活与默认配置测试
├── bin/
│   └── orca-subtask.mjs    # 零依赖 CLI 入口
└── skill/
    └── SKILL.md            # 主聊天派发规范 Skill
```

## 本地开发与校验

```sh
# 校验清单、运行单元测试、执行插件检查
orca plugin validate .
orca plugin test .
orca plugin check .

# 验证当前 Git HEAD 可生成标准 Orca 发布条目
orca plugin release-entry . --json
```

## License

[MIT](./LICENSE)
