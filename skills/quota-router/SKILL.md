---
name: quota-router
description: "Quota-aware, model-agnostic multi-agent orchestration on top of Orca's native /orchestration. 当用户输入 /quota-router、要求「按额度自动路由 / 多 agent 并行 / 分配 worker / 根据 5h 与周额度挑选模型和推理强度」时使用。Use when the user invokes /quota-router or asks to split work across Orca workers while routing each subtask to the best live agent, model and effort by tier, workload and remaining quota."
---

# /quota-router — live-routed Orca orchestration

`/quota-router` is a thin routing layer over Orca's own `/orchestration`. The Quota Router plugin
(MCP server `quota_router`, plus a bundled CLI fallback for WSL / non-MCP sessions) knows which
agents, models, efforts and quota pools are live right now; **you** (the coordinator LLM) make the
final `{agent, model, effort}` choice for every subtask. Never rely on remembered model names: they
go stale. Only use what the live `quota_*` tools return.

## Tool Invocation (MCP first, WSL / CLI fallback)

- **Preferred (native host with MCP mounted):** call the `quota_*` MCP tools directly on MCP server
  `quota_router` (`quota_get_routing_context`, `quota_resolve_effort`, `quota_record_dispatch`,
  `quota_update_dispatch`, `quota_report_rate_limit`, `quota_get_logs`).
- **WSL / no-MCP fallback:** in WSL projects (where Orca's remote `orcad` does not mount host
  plugin MCP servers) or any session where `quota_router` MCP tools are absent, run the bundled
  zero-dependency CLI right inside this skill directory with the **exact same tool names and JSON
  arguments**:

```sh
node "$HOME/.agents/skills/quota-router/scripts/quota-router-cli.mjs" --cli <tool_name> '<json_args>'
```

Example:

```sh
node "$HOME/.agents/skills/quota-router/scripts/quota-router-cli.mjs" --cli quota_get_routing_context '{"tier":"workhorse","workload":"backend"}'
```

(On WSL it automatically shares the Windows host's `~/.quota-router/state.json`, so your Orca
sidebar panel overrides, live quotas, cooldowns, and routing logs stay synchronized.)

Always follow the five steps below, in order.

## 1. Load the native Orca orchestration guide first

Resolve the Orca executable as `ORCA`, taking the first that exists:
`$ORCA_CLI_COMMAND` → `orca-dev` → `orca-ide` → `orca` → `$HOME/.orca/cli/bin/orca`.

Then run:

```sh
ORCA skills get orchestration
```

and read it fully. This keeps orchestration behavior version-matched with the user's running Orca.
All dispatching goes through Orca orchestration workers. **Never** substitute non-Orca subagents,
helper tools or in-process agents for Orca orchestration workers.

## 2. Fetch live routing context

Break the request into subtasks. For each one choose an abstract:

- `tier`: `frontier` (hardest, deepest reasoning) | `workhorse` (solid default) | `fast` (light, cheap, low latency)
- `workload`: `backend` | `frontend` | `research` | `refactor` | `review` | `debug` | `docs` | `general`

Call `quota_get_routing_context` (via MCP `quota_router`, or via the `--cli` fallback above) with
`{ tier, workload }` (optionally `requestedEffort`: `light` | `standard` | `deep` | `extreme`;
`forceRefresh: true` right after a rate-limit report). The reply contains the active `profile`, UI
`overrides`, every quota `pool` with 5h and weekly remaining % plus reset countdowns,
`circuitBrokenPools`, ranked `candidates[]` each with `eligibleModels[]` (declared `efforts`,
`suggestedEffort`, `isPreferredForTier`) and `guidance`.

## 3. Choose `{agent, model, effort}` yourself (model-agnostic)

Select from `candidates[].eligibleModels` only:

- **Overrides:** honor the user's UI choices: a model with `isPreferredForTier` wins for that tier
  unless its pool is circuit-broken; excluded models never appear, so never invent one.
- **Circuit breaker:** never route to a pool in `circuitBrokenPools` (critical or cooldown) unless
  every candidate pool is broken.
- **Dual-window balance:** weigh **5h remaining %** and **weekly remaining %** together. Prefer the
  pool with the healthier dual-window `healthScore`; spend surplus on a pool whose weekly window
  resets soon; shift traffic away from `tight` pools unless the task needs them.
- **Soft workload affinity:** backend / refactor / review / debug lean toward reasoning- or
  codex-oriented pools; frontend / research / docs lean toward broad-context (AGY-oriented) pools.
  This is a preference, not a rule: fall back across pools whenever quotas tighten.
- **Tier meaning:** read each model's `label` and `description` and its effort range to judge which is
  most capable (`frontier`), a balanced default (`workhorse`) or lightest (`fast`).
- **Effort floor:** coding and review work (backend, frontend, refactor, review, debug) must run at
  `medium` or higher. `low` is allowed only for ultra-light read-only lookups or under the `saver`
  profile. Use the model's `suggestedEffort`, or call `quota_resolve_effort` with
  `{ agent, model, requestedEffort, workload }`, so `--effort` is always a value that exact model
  declares. Never pass an effort the model does not list.

## 4. Dispatch natively via Orca `/orchestration`

Write each subtask brief to a spec file, then start workers strictly with:

```sh
ORCA orchestration worker-start --environment local --spec-file <file> \
  --worktree <current|new-child> --agent <agent> --model <model> --effort <effort>
```

- Start up to ~4 independent workers in parallel from **one** shell command, as described in the
  orchestration guide's `references/parallel-start.md`, then **end your turn** so Orca wakes you when
  workers report.
- Inherit Orca's native worktree isolation and teardown rules from the orchestration guide:
  `--worktree current` for read-only or disjoint-file work, `--worktree new-child` for parallel
  edits that could conflict. Do not invent a different isolation scheme.

## 5. Record telemetry for the Orca UI

- Immediately after each `worker-start` returns its receipt (`runId`, `taskId`, `dispatchId`,
  `terminalId`), call `quota_record_dispatch` (via MCP or `--cli`) with `taskTitle`, `agent`,
  `model`, `resolvedEffort`, `tier`, `workload`, `requestedEffort`, the receipt ids, `worktree` and
  a concise `routingReason` (<= 120 characters, e.g. "healthy dual-window pool, backend affinity").
- When Orca wakes you with `worker_done` or `escalation`, call `quota_update_dispatch`
  (`dispatchId` or `terminalId`, `status`: `done` | `failed` | `blocked` | `stopped`, short
  `outcomeNote`).
- If a worker hit a 429 or exhausted its quota, set `rateLimited: true` on `quota_update_dispatch`
  and/or call `quota_report_rate_limit` with the `poolId`, so later routing diverts immediately.
  Re-fetch routing context (`forceRefresh: true`) before re-dispatching.

## Quick rules

- Native Orca orchestration workers only; no other subagent mechanism.
- Routing decisions come from live `quota_*` data (MCP or `--cli` fallback), never from memory or hardcoded names.
- One `quota_get_routing_context` call per planned subtask (tier + workload).
- Always log every dispatch and its outcome so the Orca panel stays accurate.
