---
name: subtask-router
description: 使用 Orca Subtask Router 按项目配置的档位与硬规则派发子任务。在主聊天需要通过 Orca orchestration 派发任何子任务时使用；禁止主聊天自行决定 --agent 或 --model。
---

# Subtask Router 子任务派发规范

当你需要把工作拆分为 Orca 子任务派发给 worker 时，必须通过 `orca-subtask` 路由，**不要**自己手写 `orca orchestration worker-start --agent ... --model ...`：

执行任何命令时禁止使用 heredoc `<<` 或 here-string `<<<`。

1. **先查当前项目档位**：
   ```sh
   orca-subtask profiles
   ```
   根据返回的档位 `id` 与 `description`，挑选最贴合本次子任务性质的语义档位（例如 `default` / `review` / `fast` / `deep`）。不确定时直接省略 `--profile`（自动走项目默认档位）。

2. **通过路由器派发**（不要传 `--model` 或 `--agent`，由用户的项目面板配置和硬规则决定；**不要使用 heredoc `<<` 或 `<<<`**，以免阻塞 shell）：
   - 短任务直接传 `--spec`：
     ```sh
     orca-subtask dispatch \
       --profile <档位id> \
       --title "<简短任务标题>" \
       --worktree current \
       --spec "<完整子任务说明>"
     ```
   - 长任务先写到临时文件再传 `--spec-file /tmp/subtask-spec.md`。

3. **自定义 CLI（方案 C `--terminal` 复用终端）收尾清理**：
   - 若返回的 receipt 中 `mode === "terminal"` 且带有 `terminal` handle（如自定义 CLI），该终端在 `worker_done` 后默认保持 `retained`（不会自动关闭）。
   - 收到该 worker 的 `worker_done` 并确认无需继续交互后（且用户未要求 `--keep-open`），按 `subtaskRouter.cleanupHint` 执行：
     ```sh
     orca terminal close --terminal <handle> --json
     ```

4. **验收回填**：主聊天收到 `worker_done` 并验收结果后，记录本次档位效果：
   ```sh
   orca-subtask feedback --dispatch <dispatchId> --grade <pass|rework|escalated> --note "<简短原因>"
   ```

5. **预演排查（可选）**：
   想确认路由命中情况而不实际启动 worker 时，运行 `orca-subtask route --profile <档位id> --title "..." --spec "..."`。

6. **防递归约束**：
   - 默认只由顶层主聊天拆分子任务；被派发出来的子任务除非上游明确要求，不要再调用 `orca-subtask dispatch`。
   - `orca-subtask` 内置 `ORCA_SUBTASK_DEPTH` 深度护栏（默认上限 2），超限会自动拒绝。
