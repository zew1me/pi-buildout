# `router/auto`

A Pi virtual model that picks a **model and reasoning effort** for each task across OpenCode Go and OpenAI models.
Select it with `/model router/auto`; choosing any other model with `/model` turns routing off. Requires Pi 1.6.0 or
later.

## How it decides

The engine never asks an LLM to choose a model. A classifier only answers fixed questions about the task (intent,
horizon, risk, context shape, tool use and continuity), and deterministic code turns the answers into a route:

1. **Boundary gate.** Rules run first. Steering messages and phrases such as "go ahead" continue the current task; "new
   task: …" or implementing after a plan starts a new one; compaction, a new session and `/route reset` are hard
   boundaries. Only the remaining turns call the classifier.
2. **Classifier chain** (feature extraction only), first to answer wins:
   1. `opencode/jev-1.13-free` (System One classifier; uses the OpenCode key, see below)
   2. `openai/gpt-6-luna` through the OpenAI Decisions API (only when `OPENAI_API_KEY` is set)
   3. Luna as a chat model with a forced structured answer: `openai-codex/gpt-6-luna`, then `opencode-go/gpt-6-luna`
   4. Rules only

   Each stage has a 4 s deadline and the chain 10 s. Answers are cached by request, session synopsis and policy version.
   A low-confidence, uncertain or missing answer is a **hold**: the current route stays.

3. **Archetype → tier and effort.** An ordered if-chain maps features to one of six archetypes (`trivial`, `quick`,
   `light_edit`, `standard`, `review`, `deep`), each with a default tier (`micro`, `low`, `medium`, `high`) and effort.
   The tier is raised to the highest tier whose probability, marginalized over the classifier's distributions, clears θ
   = 1/R, with a fixed rework penalty R = 3.
4. **Is switching worth it?**
   - Never between tool calls of one prompt (`continuation` requests keep the previous model and cache).
   - Within a task the tier only rises, and only when the expected rework cost of staying beats the cold-cache penalty.
   - A downgrade needs two consecutive decisive lower decisions at task boundaries, a cold prompt cache (5 minutes since
     the last message) and a cheaper horizon cost.
   - Effort-only changes on the same model are free only for OpenAI-provided models.
5. **Candidate order.** Within the tier, a candidate scores `multiplier / position`. The quota multiplier is
   `exp(-0.25 · f / (0.98 - f))` for used fraction `f`: 1 when unused, about 0.77 at 50 %, 0.33 at 80 % and 0.06 at 90
   %, approaching 0 asymptotically at 98 %. Candidates without credentials, in cooldown, at or past 98 % of quota, too
   small for the context or without image input when needed are skipped.

Compaction and other out-of-loop (`direct`) requests go to the cheapest eligible micro-tier model. Failed requests
(`retry`) cool down the failing model, or its whole quota group for quota and rate-limit errors, then fall back to the
next candidate in the tier. Cooldowns grow ×4 from 60 s up to a week and clear on the next successful response.

The user-selected thinking level of `router/auto` is ignored: effort is part of every route.

## Quota tipping

For native OpenCode Go models, the router reads the official
[Go usage endpoint](https://opencode.ai/docs/console/go/#usage) using the same Pi credential as the model. It uses the
highest of the 5-hour, weekly, and monthly meters. Console MCP is not required: its `get_usage` reports spend and
workspace budgets, not these subscription windows.

The router refreshes in the background when selected and while in use, at most once a minute normally (or at a window
reset). It never blocks routing or polls while idle. Set `openCodeUsagePollMs` in `router.json` to change the interval
(minimum `10000`) or `0` to disable it. `/route status` shows the API meter when fresh. Samples are memory-only and
expire at the earliest reset or after two poll intervals, whichever comes first.

When the native meter is unavailable, the router uses its local ledger (`~/.pi/agent/router/quota.json`): requests per
model and quota group over rolling 5-hour, weekly, and monthly windows. Configure per-group budgets and per-model
request weights to turn the ledger into a usage fraction. Fresh provider `x-ratelimit-*` observations and explicit
cooldowns still apply even when the Go meter is available.

## Modes and commands

The router starts in **shadow** mode: it classifies and logs what it would do, but dispatches the baseline route
(`openai-codex/gpt-6.2-sol` at medium effort) and shows the would-be route in the status line.

| Command                       | Effect                                                          |
| ----------------------------- | --------------------------------------------------------------- |
| `/route` or `/route status`   | Mode, pins, last decision, classifier attempts, dropped routes  |
| `/route active`               | Apply decisions                                                 |
| `/route shadow`               | Log decisions but dispatch the baseline                         |
| `/route reset`                | Clear pins and treat the next turn as a new task                |
| `/route pin <tier\|auto>`     | Force a tier                                                    |
| `/route effort <level\|auto>` | Force an effort                                                 |
| `/route fail`                 | Cool down the last dispatched model so the next turn falls back |

Mode and pins are saved on the session branch.

## Credentials

- `openai-codex`: `/login` with a ChatGPT account (baseline, Codex models and the Luna chat classifier).
- OpenCode: set `OPENCODE_API_KEY`, or log in to **both** `opencode` and `opencode-go`. The same key serves OpenCode Go
  models and the free Jev classifier, which Pi lists under the `opencode` provider.
- `OPENAI_API_KEY` (optional): enables the OpenAI Decisions classifier.

Routes and classifiers without credentials are skipped; `/route status` lists them.

## Configuration

Settings merge in this order: built-in defaults < `~/.pi/agent/router.json` < `<project>/.pi/router.json` <
`PI_ROUTER_MODE`, `PI_ROUTER_TELEMETRY_PATH`. Invalid values are ignored with a warning. Tier lists replace the default
list for that tier.

```json
{
  "mode": "active",
  "openCodeUsagePollMs": 60000,
  "baseline": { "provider": "openai-codex", "modelId": "gpt-6.2-sol", "effort": "medium" },
  "tiers": {
    "high": [
      { "provider": "openai-codex", "modelId": "gpt-6.2-sol", "effort": "high" },
      { "provider": "opencode-go", "modelId": "kimi-k3.1-pro", "effort": "high" }
    ],
    "medium": [{ "provider": "opencode-go", "modelId": "kimi-k3", "effort": "medium" }],
    "low": [{ "provider": "opencode-go", "modelId": "qwen3.8-flash", "effort": "low" }],
    "micro": [{ "provider": "opencode-go", "modelId": "deepseek-v4.1-flash", "effort": "off" }]
  },
  "archetypes": { "review": { "tier": "high", "effort": "high" } },
  "quotaGroups": {
    "opencode-go": { "providers": ["opencode-go"], "budgets": { "fiveHour": 300, "week": 3000 } }
  },
  "modelWeights": { "opencode-go/kimi-k3.1-pro": 3 }
}
```

The default tier lists are examples; bind them to the models you want. When an archetype sets an effort, that effort
overrides the candidate's; the candidate effort applies to compaction and fallback routes.

## Telemetry

Each decision, outcome and cooldown is appended to `~/.pi/agent/router/events.jsonl` (no prompt or response text). A
failed or slow (> 250 ms) write switches active mode back to shadow.

## Test

```bash
node --test extensions/router/*.test.mjs extensions/router/*/*.test.mjs
```
