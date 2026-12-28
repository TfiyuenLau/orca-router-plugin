# orca-router-plugin

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

面向 **Orca** 的**模型无关多 Agent 额度路由、编排工作日志与原生侧边栏仪表盘**插件（插件名 **Quota Router**，ID `tfiyuenlau.quota-router`，技能 `/quota-router`，MCP `quota_router`）。

**orca-router-plugin**（插件 **Quota Router**）在 Orca 原生 `/orchestration` 之上构建了一层轻薄的抽象路由体系：每次调用 `/quota-router` 时，实时探测当前已安装 Agent 的**最新模型目录**与 **5 小时 / 周窗口剩余额度**，由协调器 LLM 按抽象档位与任务亲和度动态选择 `{agent, model, effort}`，严格通过 Orca 原生 `orca orchestration worker-start` 派发子话题，并在 Orca 原生侧边栏面板和底部状态栏中实时呈现工作日志与额度水位。

---

## 核心特性

### 1. 模型列表全自动实时发现（永不过时）

插件代码、路由规则与 `/quota-router` 技能中**不硬编码任何具体模型型号或代际名称**。模型列表完全在运行时动态获取，当模型厂商发布新前沿模型或下线旧模型时会自动同步变化：

- **数据来源**：实时调用 `orca agent models --json` 读取当前宿主上各已安装 Agent（如 `codex`、`antigravity` 及未来扩展的任意 Agent）的实时模型目录、默认标记、描述信息与声明的思考强度列表（`efforts`）。
- **四重自动刷新机制**：
  1. **插件启动 / 升级重启时**立即探测最新模型目录与额度池；
  2. **后台定时同步**：额度池按设置间隔（默认 60 秒）轮询，模型目录每 **10 分钟**自动重新探测一次；
  3. **每次 `/quota-router` 路由前**：MCP 工具 `quota_get_routing_context` 会按 15 秒缓存窗口（或 `forceRefresh: true`）实时拉取最新模型与额度，并过滤掉非 Worker 类型的内置编排器模型；
  4. **面板手动刷新**：点击侧边栏右上角刷新按钮（或命令面板执行 `Quota Router：刷新实时模型列表与额度池`）可立即触发全量同步。
- **旧模型下线兼容**：若用户在 UI 槽位中曾手动绑定过某个首选模型，而该模型随后被厂商下线，面板会自动标记「已不在实时列表」，路由时安全回退至最新可用模型，不会导致派发失败。

### 2. 双窗口负载均衡与抽象路由

- **三档抽象能力**：`旗舰攻坚 (frontier)`、`日常主力 (workhorse)`、`轻量探索 (fast)`，具体选型交由协调器 LLM 结合实时模型元数据动态择优，并支持在侧边栏面板中为每个档位点选「首选模型」或「排除名单」。
- **动态思考强度映射**：抽象思考强度（`light` / `standard` / `deep` / `extreme`）自动钳制到目标模型实际声明的 `efforts` 档位；编码、重构、调试与审查类任务默认维持 **≥ medium** 底线，仅轻量只读探索或「省额优先」模式允许下探至 `low`。
- **多池 5h + 周额度联合均衡**：独立纳管 `Codex 额度池`、`AGY Gemini 池` 与 `AGY Claude/GPT 池`（架构可插拔扩展其他 CLI），综合 5 小时窗口与周窗口剩余比例及重置倒计时计算健康度；剩余 ≤ 25% 标记偏紧，≤ 5% 或遇到 429 冷却自动熔断切池。
- **软亲和 + 弹性跨池**：后端 / 重构 / 审查 / 调试软倾向高推理 / Codex 类额度池，前端 / 调研 / 文档软倾向长上下文 / AGY 类额度池，任一池额度紧张时无缝跨池替代。

### 3. Orca 原生 UI 仪表盘与工作日志

- **原生组件面板**（`ui: "components"`，右侧边栏）：
  - 顶部实时模型目录计数与上次同步时间、多池 5h / 周窗口进度条与一键解除冷却；
  - **路由日志**：展示来源（`编排路由` / `手动启动`）、目标模型、思考强度、抽象档位、路由理由、Run/Task/Dispatch ID、耗时和缓存命中率，支持筛选与聚焦对应子话题。
  - **活跃子话题**：查看缓存命中率，一键聚焦、保持打开（`keep-open`）或终止（`worker-stop`）。
  - 缓存命中率按缓存读取 Token 数除以输入 Token 总数计算。插件读取本机和运行中的 WSL 发行版内的 Codex、Antigravity 与 Claude 用量。缺少用量或会话关联时显示「暂无数据」，有用量且零命中时显示 `0%`。
  - **策略与槽位**：一键切换「均衡模式 / 质量优先 / 省额优先」，配置各抽象档位首选与排除模型，查看并同步 `/quota-router` 技能；
  - **统计与导出**：按近 24 小时 / 近 7 天 / 全部统计各额度池与档位分布，支持导出 JSON 或 Markdown 报告。
- **底部状态栏常驻条目**：实时显示当前策略档位、最紧额度池水位与活跃子话题数量。

---

## 架构总览

```text
用户调用 /quota-router <任务>
  │
  ├─ 1. 执行 ORCA skills get orchestration         ← 始终加载与当前 Orca 版本匹配的原生编排指南
  ├─ 2. 调用 MCP quota_get_routing_context ───────► mcp/server.mjs（零依赖 stdio MCP Server `quota_router`）
  │                                                 ├─ 实时探测 orca agent models --json
  │                                                 ├─ 实时探测 agy usage（Gemini + Claude/GPT 双池）
  │                                                 └─ 读取 ~/.codex/sessions 最新 rate_limits
  ├─ 3. 协调器 LLM 从实时候选目录择优 {agent, model, effort}
  ├─ 4. 执行 ORCA orchestration worker-start …     ← 严格走 Orca 原生子话题与 worktree 隔离
  └─ 5. 调用 quota_record_dispatch / quota_update_dispatch
                                                    │
                    ┌───────────────────────────────┘
                    ▼
          ~/.quota-router/state.json（原子持久化共享状态，支持 QUOTA_ROUTER_DATA_DIR 覆盖）
                    ▲
                    │（文件变更 2.5s 内自动推送）
       src/worker.ts（插件后台 Worker + Hook/Event 捕获）
                    │
                    ▼
       src/panel.tsx（Orca 原生组件侧边栏） + 状态栏（路由：均衡）
```

---

## 安装与更新指南

### 方式一：通过 Orca 图形界面（推荐日常用户）

1. **安装**：打开 Orca **设置 → 插件（Plugins）**，选择从 Git URL 安装并填入：
   ```text
   https://github.com/TfiyuenLau/orca-router-plugin.git
   ```
   核对插件权限列表后点击批准，安装完成即自动启用并同步 `/quota-router` 技能到 `~/.agents/skills/quota-router/SKILL.md`。
2. **更新**：在 **设置 → 插件 → Quota Router** 中点击 **更新**（或开启自动更新）；如新版不满意，可直接在插件详情页一键回滚到上一版本。

### 方式二：通过 Orca CLI 一键安装与更新

**首次安装**（仓库已发布 `vX.Y.Z` 附注标签时自动跟踪最新语义化版本；如需跟踪 `main` 最新提交可加 `--ref main`）：

```bash
# 第一步：检查插件权限并获取审批指纹
orca plugin install https://github.com/TfiyuenLau/orca-router-plugin.git

# 第二步：核对权限清单后带指纹批准安装
orca plugin install https://github.com/TfiyuenLau/orca-router-plugin.git --approve <fingerprint>

# （可选）直接跟踪 main 分支最新提交：
orca plugin install https://github.com/TfiyuenLau/orca-router-plugin.git --ref main
```

**日常更新**（同仓库且未新增权限/命令时，Orca 会自动沿用已有授权，**无需再次审批**；重启后会自动同步最新 `/quota-router` 技能）：

```bash
orca plugin update tfiyuenlau.quota-router
```

如果你已克隆本仓库到本地，也可以使用内置管理脚本一步完成安装/更新及技能同步：

```bash
npm run orca:install   # 等价于 node scripts/orca-manage.mjs install
npm run orca:update    # 等价于 node scripts/orca-manage.mjs update
```

### 方式三：本地开发热重载模式

适合修改源码实时预览（保存 `src/panel.tsx` 或 `src/worker.ts` 后 Orca 自动热重载）：

```bash
orca plugin dev load .
# 首次需按提示加 --approve <fingerprint>
npm run sync-skill     # 将本地 skills/quota-router/SKILL.md 同步到 ~/.agents/skills/
```

---

## 使用 `/quota-router`

安装并开启插件后，在任意新启动的 Agent 会话中输入：

```text
/quota-router <你的需求或拆分目标>
```

协调器将自动：
1. 调用 `orca skills get orchestration` 获取当前 Orca 版本的原生编排指令；
2. 通过 `quota_router` MCP（或在 WSL 项目中通过随技能自动同步的零依赖 `--cli` 脚本）实时获取最新可用模型目录与三池 5h / 周额度；
3. 按抽象档位、双窗口负载均衡、软亲和度与思考强度底线选定最优 `{agent, model, effort}`；
4. 通过 `orca orchestration worker-start --environment local ...` 并行派发原生子话题；
5. 自动将每次路由决策、状态流转与 429 熔断同步到 Orca 右侧边栏 **Quota Router** 面板。

### WSL 项目无缝兼容

在 Windows 上使用 Orca 打开 WSL 项目时，Agent 运行在 WSL 的 `orcad` 环境中（不挂载 Windows 宿主插件 MCP，且 `$HOME` 与 Windows 隔离）。本插件已内置三层自动兼容：

1. **自动同步到 WSL 技能目录**：插件激活、升级或执行 `npm run sync-skill` /「同步技能」按钮时，会自动探测本机已安装的 WSL 发行版（自动跳过 Docker/Rancher/Podman 系统发行版），同步写入 `~/.agents/skills/quota-router/SKILL.md` 及独立执行脚本 `~/.agents/skills/quota-router/scripts/quota-router-cli.mjs`，并在 `~/.gemini/config/skills` 或 `~/.claude/skills` 存在时自动维护软链接。
2. **WSL 无 MCP 兜底通道**：当 WSL 会话中未挂载 `quota_router` MCP 时，`/quota-router` 技能会自动改用 `node ~/.agents/skills/quota-router/scripts/quota-router-cli.mjs --cli <tool_name> '<json_args>'` 调用全部 6 个路由与日志工具。
3. **自动共享 Windows 宿主的 `state.json`**：在 WSL 内运行时，`quota-router-cli.mjs` / `mcp/server.mjs` 会自动定位 `/mnt/c/Users/<winUser>/.quota-router/state.json`，与 Windows 侧边栏面板实时共享模型排除名单、策略档位、实时额度水位与调度日志。

> 可选：如需在 WSL 侧的 Codex / AGY / Claude 中也以原生 MCP 工具形式挂载，可指向固定路径 `node /home/<user>/.agents/skills/quota-router/scripts/quota-router-cli.mjs`（无外部依赖，插件升级时自动同步更新）。

---

## 界面中文字体建议

本插件侧边栏采用 Orca 官方原生组件模式（`"ui": "components"`），所有排版、主题色与字体均由 Orca 宿主统一渲染（插件无法也不应强行注入 CSS `font-family`）。

如果在 Windows 下希望中文界面显示更清晰锐利，建议在 **Orca 设置 → 外观 / 字体（Interface Font）** 中选择现代中文字体（例如 `HarmonyOS Sans SC`、`Noto Sans SC`、`PingFang SC` 或 `Microsoft YaHei UI`），本插件面板与 Orca 宿主界面将自动同步生效。

---

## 校验与发版（维护者）

```bash
npm run validate         # 校验 orca-plugin.json 清单与能力声明
npm run check            # 渲染面板全部检查场景（empty / active / tightQuota）
npm run test:plugin      # 运行全部单测（核心引擎 + 面板 + Worker + MCP）
npm run test:mcp         # 单独运行 MCP Server 端到端协议测试
npm run release-check    # 执行上述全部发布门禁
```

发布新版本（参见 [Orca 插件发布文档](https://orca.dev/docs/plugins/publish)）：

1. 同步更新 `orca-plugin.json` 与 `package.json` 中的 `version`；
2. 运行 `npm run release-check` 确保全量门禁通过；
3. 提交改动并打**附注（annotated）语义化版本标签**（`orca plugin update` 会自动跟踪最新的 `vX.Y.Z` 标签）：
   ```bash
   git add -A
   git commit -m "chore: release v0.7.0"
   git tag -a v0.7.0 -m "Release v0.7.0"
   git push origin main --follow-tags
   ```
4. 如需登记到自定义 `orca-catalog.json`，执行 `node scripts/release.mjs --release-entry` 获取精确的发布条目并原样粘贴至 Catalog 清单。

---

## 目录结构

```text
orca-plugin.json        插件清单（面板、状态栏、命令、中文设置项、Hook、事件、MCP）
src/
  types.ts              零硬编码共享领域类型定义
  protocol.ts           面板 ↔ Worker 强类型通信契约
  worker.ts             后台 Worker（定时探测模型与额度、状态文件监听、状态栏、Hook/Event）
  panel.tsx             Orca 原生组件侧边栏仪表盘
  panel.check.ts        orca plugin check 场景定义
  skill-sync.ts         /quota-router 技能自动同步模块
  core/                 状态存储、动态模型目录、多池额度探测、抽象路由引擎与单测
mcp/
  server.mjs            零依赖 stdio JSON-RPC MCP Server（6 个路由与日志工具）
  server.test.mjs       MCP 端到端测试
skills/quota-router/
  SKILL.md              /quota-router 技能定义（运行时联动原生 /orchestration）
scripts/
  orca-manage.mjs       一键安装 / 更新 / 本地开发辅助脚本
  sync-skill.mjs        手动或 Dry-run 同步技能脚本
  release.mjs           发布门禁与 release-entry 生成脚本
```

---

## 许可证

本项目采用 **[MIT + NO CLAUDE License (`MITNC-1.0`)](LICENSE)**（上游规范：[`the-shop/mitnc`](https://github.com/the-shop/mitnc)，SPDX：`LicenseRef-MITNC-1.0`）。

- 对除 Anthropic, PBC 及其关联方以外的所有个人、研究者与组织授予与 MIT 相同的自由使用、修改与分发权限；
- 按 `MITNC-1.0` 第 2 节，保留针对排除方的全部权利（含文本与数据挖掘退出声明）。
