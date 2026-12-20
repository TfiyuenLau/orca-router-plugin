# Orch Router

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

**模型无关的多 Agent 额度路由 + Orca 原生侧边栏仪表盘。** / *Model-agnostic multi-agent quota router, routing work log and native sidebar dashboard for Orca.*

Orch Router 让 `/orca-orch` 在 Orca 原生 `/orchestration` 之上，按 **实时** 的 agent / 模型 / 推理强度 / 额度（5 小时窗口 + 每周窗口）为每个子任务挑选最合适的 worker，并把派发记录写回 Orca 面板。
插件与代码中 **不硬编码任何具体模型名或版本代号**：模型列表、可选 effort 与额度池全部在运行时探测。

## 架构 / Architecture

```
 /orca-orch (SKILL.md)         ← 协调者 LLM 读取并遵循
        │  ① ORCA skills get orchestration   （始终加载与当前 Orca 版本匹配的原生指南）
        │  ② orch_get_routing_context ───────────────► MCP Server  mcp/server.mjs  (零依赖, stdio JSON-RPC)
        │  ③ LLM 在 candidates 中自行选择 {agent, model, effort}      │  orca agent models --json
        │  ④ orca orchestration worker-start …                         │  agy usage
        │  ⑤ orch_record_dispatch / orch_update_dispatch               │  ~/.codex/sessions/**/*.jsonl (rate_limits)
        ▼                                                              ▼
 Orca 原生 /orchestration        共享状态  ~/.orch-router/state.json  (RouterState, 原子写入)
                                        ▲
 Plugin Worker (src/worker.ts) ─────────┘── Native Components 面板 (src/panel.tsx) + 状态栏 (Orch: <profile>)
```

| 组件 / Component | 路径 / Path | 作用 / Role |
| --- | --- | --- |
| Plugin Worker | `src/worker.ts` | 后台刷新额度与 worker、读写 `state.json`、同步 skill |
| Native UI | `src/panel.tsx` + 状态栏 | 路由档位、模型 override、额度池、工作日志与统计 |
| MCP Server | `mcp/server.mjs` | 6 个工具：`orch_get_routing_context`、`orch_resolve_effort`、`orch_record_dispatch`、`orch_update_dispatch`、`orch_report_rate_limit`、`orch_get_logs` |
| Skill | `skills/orca-orch/SKILL.md` | `/orca-orch` 工作流，最终仍走 Orca 原生 `/orchestration` |
| Skill sync | `src/skill-sync.ts`, `scripts/sync-skill.mjs` | 安装到 `~/.agents/skills/orca-orch/SKILL.md` |

共享状态目录由 `ORCH_ROUTER_DATA_DIR` 指定，默认 `~/.orch-router`。`state.json` 缺失或损坏时会自动回退到空状态。

## 零硬编码模型的抽象路由 / Abstract routing

- **抽象档位 tier**：`frontier`（最强推理）｜`workhorse`（均衡主力）｜`fast`（轻量低延迟）。
  具体由协调者根据实时 `label` / `description` / `efforts` 判断，用户可在面板里为每个 tier 设置首选或排除的模型。
- **抽象 effort**：`light` / `standard` / `deep` / `extreme`，由 `orch_resolve_effort` 严格钳制到该模型 *实际声明* 的 efforts。
  编码 / 评审类 workload（backend、frontend、refactor、review、debug）强制 **≥ medium**；仅超轻只读查询或 `saver` 档位允许 low。
- **双窗口负载均衡 (5h + weekly)**：`healthScore = 0.7·min(5h, weekly) + 0.3·avg`，周窗口即将重置且仍有富余时加“快过期”奖励；
  剩余 ≤ 25% 为 `tight`，≤ 5% 为 `critical`，429 / 手动冷却为 `cooldown`（熔断）。熔断池只有在全部池都熔断时才会被选择。
- **软亲和**：backend / refactor / review / debug 略偏向推理 / codex 类池；frontend / research / docs 略偏向长上下文 / AGY 类池，额度紧张时可无缝跨池回退。
- **遥测来源**：`orca agent models --json`、`agy usage`（两个额度池 `antigravity:gemini`、`antigravity:claude-gpt`）、最新 `~/.codex/sessions/**/*.jsonl` 的 `rate_limits`（`codex:default`）。结果缓存 15 秒，`forceRefresh: true` 可强制刷新；设置 `ORCH_ROUTER_DISABLE_LIVE_PROBE=1` 可关闭探测（离线 / 测试）。

## 本地开发安装 / Local dev install

```sh
orca plugin dev load .                        # 加载本目录；未批准前插件不会运行，退出码 3 并打印 fingerprint
orca plugin dev load . --approve <fingerprint> # 使用上一步输出的 fingerprint 批准 (trusted-worker + MCP server)
npm run sync-skill                # 把 /orca-orch skill 安装到 ~/.agents/skills/orca-orch/
node scripts/sync-skill.mjs --dry-run   # 仅预览，不写入
```

插件设置 `autoSyncSkill`（默认开启）也会在启动时自动同步 skill；面板与命令面板里有 “Install / Sync /orca-orch Skill”。
MCP Server 通过 `orca-plugin.json` 的 `contributes.mcpServers` 注册为 `orch_router`，也可手动运行：`node mcp/server.mjs`。

## 使用 /orca-orch / Usage

在任意 agent 会话中输入 `/orca-orch <任务描述>`。协调者会：

1. 解析 `ORCA`（`ORCA_CLI_COMMAND` → `orca-dev` → `orca-ide` → `orca`）并执行 `ORCA skills get orchestration`；
2. 对每个子任务调用 `orch_get_routing_context({ tier, workload })`；
3. 在返回的 `candidates[].eligibleModels` 中自行选择 `{agent, model, effort}`（遵守 override、熔断、双窗口余量与 effort 下限）；
4. 用 `ORCA orchestration worker-start --environment local --spec-file … --worktree <current|new-child> --agent … --model … --effort …` 原生派发（一次最多并行约 4 个，然后结束本轮等待 Orca 唤醒）；
5. 立即 `orch_record_dispatch`，收到 `worker_done` / `escalation` 后 `orch_update_dispatch`，遇到 429 则 `orch_report_rate_limit`。

## 验证与发布 / Validate & publish

```sh
npm run test:mcp                  # node --test mcp/server.test.mjs
npm run validate                  # orca plugin validate . --json
npm run check                     # orca plugin check . --json
npm run test:plugin               # orca plugin test . --json
npm run release-check             # 以上全部；加 -- --release-entry 额外输出 release-entry
node scripts/release.mjs --release-entry
```

发布 (Publish，参见 <https://orca.dev/docs/plugins/publish>)：

1. 提交所有改动（Orca 从 Git `HEAD` 读取插件文件，未提交内容会被忽略）并打版本标签。
2. 运行 `orca plugin release-entry . --json`，输出包含 `version`、完整 `commit`、`contentHash`、`minOrcaVersion`、`executionProfile` 等字段。**原样**粘贴，不要手改。
3. 直接以该 Git 仓库（GitHub / GitLab）分发；或把条目放进你自己的 catalog 仓库根目录的 `orca-catalog.json`（对应插件 `id` 的 `releases` 数组，最新在前），再把 catalog 仓库添加到 Orca。

```jsonc
// orca-catalog.json (示意 / sketch — 以 release-entry 实际输出为准)
{
  "plugins": [
    { "id": "orch-router", "releases": [ /* ← 粘贴 orca plugin release-entry 的输出 */ ] }
  ]
}
```

## 目录结构 / Layout

```
orca-plugin.json        插件清单（面板、状态栏、命令、设置、MCP）
src/                    worker / panel / 共享类型 / skill-sync
mcp/server.mjs          零依赖 MCP Server（+ server.test.mjs）
skills/orca-orch/       /orca-orch skill
scripts/                sync-skill.mjs, release.mjs
```

Orca 插件开发参考 / Plugin authoring: <https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md>

## 许可证 / License

本项目采用 **[MIT + NO CLAUDE License (`MITNC-1.0`)](LICENSE)**（上游规范：[`the-shop/mitnc`](https://github.com/the-shop/mitnc)，SPDX：`LicenseRef-MITNC-1.0`）。

- 对除 Anthropic, PBC 及其关联方以外的所有个人、研究者与组织授予与 MIT 相同的自由使用、修改与分发权限；
- 按 `MITNC-1.0` 第 2 节，保留针对排除方的全部权利（含文本与数据挖掘退出声明）。
