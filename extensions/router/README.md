# `router/auto`

A Pi virtual model that picks a **model and reasoning effort** for each task across OpenCode Go, OpenCode, OpenAI,
GitHub Copilot, Claude (through the `claude-bridge` provider) and Gemini (through the `antigravity` provider). Select it
with `/model router/auto`; choosing any other model with `/model` turns routing off. Requires Pi 1.9.0 or later.

## How it decides

The engine never asks an LLM to choose a model. A classifier only answers fixed questions about the task (intent,
horizon, risk, context shape, tool use and continuity), and deterministic code turns the answers into a route:

1. **Boundary gate.** Rules run first. Steering messages and phrases such as "go ahead" continue the current task
   without calling the classifier. "new task: …" or implementing after a plan starts a new one, and compaction, a new
   session and `/route reset` are hard boundaries; these still call the classifier for their features. Other turns call
   it to decide whether they continue the task.
2. **Classifier chain** (feature extraction only), first to answer wins:
   1. `opencode/jev-1.13-free` (System One classifier; uses the OpenCode key, see below)
   2. `openai/gpt-6-luna` through the OpenAI Decisions API (only when `OPENAI_API_KEY` is set)
   3. Luna as a chat model with a forced structured answer: `openai-codex/gpt-6-luna`, then `opencode-go/gpt-6-luna`
   4. Rules only

   Each stage has a 4 s deadline and the chain 10 s. Answers are cached by request, session synopsis and policy version.
   A low-confidence, uncertain or missing answer is a **hold**: the current route stays.

3. **Archetype → tier and relative intelligence.** An ordered if-chain maps features to one of six archetypes. The tier
   is raised to the highest tier whose probability, marginalized over the classifier's distributions, clears θ = 1/R,
   with a fixed rework penalty R = 3. A higher tier from that calculation or a failure floor takes precedence over the
   original archetype's score range.
4. **Is switching worth it?**
   - Never between tool calls of one prompt (`continuation` requests keep the previous model and cache).
   - Within a task the tier only rises, and only when the expected rework cost of staying beats the cold-cache penalty.
   - A downgrade needs two consecutive decisive lower decisions at task boundaries, a cold prompt cache (5 minutes since
     the last message) and a cheaper horizon cost.
   - Effort-only changes on the same model are free only for OpenAI-provided models.
5. **Candidate order.** Prefer the archetype's inclusive range in its tier. If the band has no eligible route, try
   routes at or above its minimum before going below it. Within those choices a candidate ranks by `base × multiplier`.
   Inside the archetype's band, a scored route with a [cost weight](#artificial-analysis-cost-weights) uses
   `weight ^ costExponent` as its base. The global default is 0.15, so each doubling of cost per task costs about the
   same as 29 % quota use. `light_edit` uses 0.05, so cheaper routes hold only a slight edge. Unweighted routes and
   out-of-band fallbacks use `1 / position`; built-in tiers are ordered by ascending relative intelligence. The quota
   multiplier is `exp(-0.25 · f / (0.98 - f))` for used fraction `f`: 1 when unused, about 0.77 at 50 %, 0.33 at 80 %
   and 0.06 at 90 %, approaching 0 asymptotically at 98 %. Candidates without credentials, in cooldown, at or past 98 %
   of quota, too small for the context, without image input when needed, or without the scored effort in Pi's model
   catalog are skipped. Pi must be able to dispatch the exact effort; a lower effort does not inherit its score. **Ties
   go to the maker's own service.** Every provider is tagged `direct` (the maker's own subscription or API:
   `openai-codex`, `openai`, `claude-bridge`, `antigravity`) or `reseller` (a gateway serving other makers' models:
   `opencode-go`, `opencode`, `github-copilot`). When two candidates in a tier score exactly the same after the quota
   multiplier, a `direct` route is chosen over a provider with no tag, and that over a `reseller`; the configured order
   breaks any remaining tie. This is only a tie-break: a better cost weight or quota multiplier still wins, and it
   applies in every tier and archetype. Set your own tags with `providerKinds` in `router.json`.

| Archetype    | Tier   | Default effort for unscored routes | Relative intelligence |
| ------------ | ------ | ---------------------------------- | --------------------- |
| `trivial`    | micro  | low                                | 18–33                 |
| `quick`      | low    | low                                | 34–44                 |
| `light_edit` | low    | medium                             | 45–55                 |
| `standard`   | medium | medium                             | 51–55                 |
| `review`     | medium | high                               | 55–56                 |
| `deep`       | high   | high                               | 57–65                 |

The [built-in model set](core/model-policy.ts) scores exact model–effort pairs. The bands intentionally overlap, so one
pair can serve more than one archetype. MiMo Flash and Pro use `off` (no reasoning effort specified).

For compaction and other out-of-loop (`direct`) requests, shadow mode uses the configured baseline. Active mode starts
with the highest-ranked eligible micro route, without applying an archetype score band. In the built-in order that's MAI
Code 2 Flash Low or Luna Low (score 10, below the trivial band) when eligible and ranked first; quota or custom tier
lists can change the pick. If no micro route is eligible, active mode looks in higher tiers from lowest to highest, then
tries the baseline. If the chosen route and baseline can't be resolved, the router can use the previous model if
available.

On `retry`, context overflow keeps the failed model without a cooldown so Pi can compact and retry. Other failures cool
down the failing model, or its quota group for quota and rate-limit errors. Shadow mode then retries the same model.
Active mode tries another eligible pair; if candidates are exhausted it tries the baseline, then the failed model if the
baseline is unavailable.

Cooldowns normally start at 60 s, but a first quota or client error starts at backoff step 2 (16 minutes). The backoff
multiplies by four on each repeat failure. A longer provider `Retry-After` can extend the cooldown, but the wait is
capped at one week; the streak stops growing at the step that reaches the cap. A successful response clears the
responding model's cooldown and its quota group's cooldown, but not another model's cooldown.

A quota group hold would otherwise only end by expiring: while it is in force nothing is sent to the group, so no
success can arrive to clear it. Two signals lift it early:

- **Native meter.** Each new Go or Codex meter reading reconciles the provider's group hold. A reading whose poll was
  sent after the hold began and shows room (below 98 %) clears it. A reading at or past 98 % moves the hold's end to
  when the exhausted windows reset (the latest of them, never more than a week away), shorter or longer. A shorter end
  is journaled as a clear followed by the new hold, so other instances do not keep the longer one.
- **Probe.** Once a group hold has lasted 30 minutes, the group's routes are eligible again for the next prompt or retry
  the router decides, and the request sent there is the probe. The probe is journaled on the hold, so this and other
  instances keep the group held for the next interval, which doubles with each probe up to four hours. Other instances
  see the probe within one fold interval (about 15 s), so two instances can occasionally probe at once. A successful
  response clears the hold through the usual path; a failure re-holds it. A probe lifts only the hold: while a fresh
  meter, configured budget or rate-limit header puts the group at or past 98 %, its routes stay excluded and no probe is
  sent. Out-of-loop (`direct`) requests never probe. A hold written before holds recorded their start is due a probe at
  once, and any meter reading with room clears it.

Pi's thinking level for `router/auto` is ignored. `/route effort` can prefer another eligible scored pair with that
exact effort in the chosen tier. Terra `xhigh`, Astra `max`, and Fable `xhigh` are never routed, even with a pin or
custom config.

## Quota tipping

For native OpenCode Go models using a plain API key saved with `/login` or the `OPENCODE_API_KEY` environment variable,
the router reads the [official Go usage endpoint](https://opencode.ai/docs/console/go/#usage). It uses the highest of
the 5-hour, weekly, and monthly meters. Console MCP is not required: its `get_usage` reports spend and workspace
budgets, not these subscription windows.

Polling is off by default. Set `PI_ROUTER_OPENCODE_USAGE=1` in Pi's environment to opt in, and only do so if Go uses
Pi's built-in provider with no Go auth, endpoint, or header overrides. Pi does not expose enough metadata to rule out
every override. If you already saved an OpenCode Go API key with `/login`, you don't need to set `OPENCODE_API_KEY`.
When Pi reports stored Go auth, the poller reads the Go entry from the agent directory's `auth.json` asynchronously on
first use. It caches only the literal key in memory and discards it and the allowance sample when the file changes. A
rejected key is not reused until the file changes or the router restarts. The poller never calls Pi's auth resolvers,
executes credential commands, or forwards custom headers. OAuth, runtime keys, credential templates, and proxy setups
use the local ledger. This does not change auth for actual model requests.

Once opted in, the router refreshes in the background when selected and while in use, normally once a minute or at a
window reset. It never waits for the poll or polls while idle. Set `openCodeUsagePollMs` in `router.json` to change the
interval (minimum `10000`) or `0` to disable it. `/route status` shows the API meter when fresh.

Samples are memory-only and checked against the current key at each routing decision. A fresh same-key sample remains
usable on a rule-only user continuation, even when a refresh is pending. An unavailable or changed key clears the sample
and cancels its request. A same-key sample can survive a same-process `session_start`; disabling polling, switching away
from `router/auto`, and session shutdown clear it and cancel any in-flight refresh. Samples expire at the earliest meter
reset or after two poll intervals, whichever comes first.

### ChatGPT/Codex subscription meter

`openai-codex` has the same opt-in treatment. Set `PI_ROUTER_CODEX_USAGE=1` in Pi's environment and the router reads the
subscription's 5-hour and weekly limits from `https://chatgpt.com/backend-api/wham/usage`, the endpoint the Codex CLI
itself polls. It is **undocumented** and OpenAI may change or remove it without notice, so a changed shape or any
failure silently falls back to the local ledger. It does not need an API key; it needs the ChatGPT login you saved with
`/login`.

- Only a stored OAuth login on Pi's native `https://chatgpt.com/backend-api` provider is used. Environment keys,
  provider overrides and custom base URLs are ignored. The poller reads the `openai-codex` entry of `auth.json`
  asynchronously on first use, forwards only the access token and account id, and never refreshes or writes the login:
  Pi refreshes it when a model request needs it, and the router picks up the new file. A token within a minute of expiry
  is not used.
- The fraction is the highest window's used percentage, read by content rather than position, since plans differ in
  which windows they enforce (a plan with one window works). An account the endpoint reports as blocked counts as fully
  used. A malformed window rejects the whole sample.
- Same lifecycle as Go: prompt-driven, memory-only, throttled, expiring at the earliest reset or after two intervals.
  Unlike Go, any failed poll clears the sample, including a rejected token (401/403). It is also cleared on a changed
  account, switching away from `router/auto`, or shutdown. A token rotation for the same account keeps a still-valid
  sample. Within a minute of the login's expiry no poll is sent with it, but the sample is kept. Set `codexUsagePollMs`
  in `router.json` (default `60000`, minimum `10000`, `0` to disable).
- A fresh sample supersedes configured `openai-codex` budgets and the local request estimate; response-header
  observations and cooldowns still apply. `/route status` shows `ChatGPT/Codex subscription (undocumented API)`.

### Claude Code and Antigravity meters

Both are on by default and need no setup or login. Like the Go and Codex meters, a fresh reading supersedes the local
request estimate for that provider's models, a used-up window takes its routes out of the running until the reading
expires, and a reading can lift or extend a group hold. Both appear in `/route status` while fresh and live in memory
only.

- **Claude (`claude-bridge`), read passively.** Claude Code reports plan usage as rate-limit events, and
  `pi-claude-bridge` hands them to Pi as `anthropic-ratelimit-unified-*` headers on its responses. The router reads
  those headers and sends nothing itself: no polling, no credentials, no Anthropic API or admin key. The fraction is the
  highest plan window the event reports (5-hour, weekly, per-model weekly). Extra Usage ("overage") is ignored, and a
  `rejected` status counts as fully used. A reading holds until its window resets or ten minutes pass without another; a
  rejection whose window has already reset is ignored. It can understate a window the event did not mention. The bridge
  answers HTTP 200 even for a rejected plan (it can serve it from Extra Usage), so the router reads the headers, not the
  status, to decide whether quota is available. Set `"claudeBridgeUsage": false` to turn the meter off.
- **Antigravity, polled from the CLI.** After a prompt, at most once per `antigravityUsagePollMs` (default `60000`,
  minimum `10000`, `0` to disable), and only while an Antigravity bridge route is selected or routable, the router runs
  `agy usage --output-format json` in the background with a hard timeout and output cap. It needs agy 1.5.22 or later,
  never falls back to `-p /usage` (older agy versions bill that as a model turn), and never reads or copies agy's login.
  `AGY_BIN` selects the binary to run, as it does for the bridge, and `PI_ROUTER_ANTIGRAVITY_USAGE=0` disables the poll
  for that process. Gemini and Claude/GPT models draw on separate pools, so each model follows its own pool's reading.
  The group's hold follows only the pools of the Antigravity models the router can send to (Gemini, by default): a
  reading lifts it when one of those pools has room, and extends it only when all of them are used up.

Antigravity caveats:

- `agy usage` carries no account id, so the reading is for the login the host `agy` is signed in with. That is the
  bridge's account unless `agy` is pointed at another login; if it is, disable the poll. The command is unavailable when
  agy is signed in with a Gemini API key.
- Google's [FAQ](https://antigravity.google/docs/faq) (revised 2026-12-01) permits running the unmodified CLI, including
  headless and as a tool from another harness, and forbids using Antigravity OAuth tokens in third-party software; the
  router only runs the CLI. `agy usage` is
  [documented for scripts](https://antigravity.google/docs/cli/commands/usage/). Forum answers from November 2026, which
  predate that revision, called wrapping `agy -p` or polling loops unsupported, and nothing published addresses periodic
  read-only checks. The poll is at most one short command per `antigravityUsagePollMs` (one a minute by default; a
  shorter interval means more often), and only while you are prompting. Turn it off if that is more risk than you want.

The ledger still counts bridge replies as Pi receives them. It does not count separate CLI or tool calls as router
requests, and the Antigravity bridge's token totals may be estimates rather than billing data.

When the native meter is unavailable, the router uses its local ledger (`~/.pi/agent/router/quota/`): requests per model
and quota group over rolling 5-hour, weekly, and monthly windows. Configure per-group budgets and per-model request
weights to turn the ledger into a usage fraction. A fresh native Go, Codex, Claude or Antigravity meter is authoritative
and supersedes those local request/budget estimates, so the configured budgets apply only while the native sample is
unavailable or stale. Fresh provider `x-ratelimit-*` observations and explicit cooldowns still apply even when a native
meter is available.

The ledger counts every response a Pi process with this extension receives, whichever model is selected, because
subscription quotas don't care whether `router/auto` chose the model. Only `router/auto` turns apply routing side
effects (failure cooldowns, escalation floors and telemetry).

All Pi processes on the machine share the ledger in two tiers, with no database:

- **Journals.** Each Pi instance appends its own usage, cooldown and observation events to
  `quota/journals/<pid>-<id>.jsonl`. Each journal has one writer, so it needs no lock. `/new` and `/clear` keep the
  instance and its journal.
- **Aggregate.** Every 15 s, and at session start, an instance tries to take `quota/aggregate.lease`. If another
  instance holds it, the instance skips folding without waiting. The holder folds every journal past its watermark into
  `quota/aggregate.json`, a file of usage buckets, cooldowns, observations and per-journal watermarks. It writes the new
  file with one atomic rename. A lease expires after 30 s, so a crashed holder blocks nobody for long.
- **View.** Routing reads the aggregate plus this instance's own events that the aggregate has not yet folded. Other
  instances' usage appears within about one fold interval.

Usage is kept per minute for six hours and per hour after that, for a month. A fully folded journal of an exited process
is deleted once it is older than the month window, so the aggregate can always be rebuilt from the journals. A
single-file `quota.json` from earlier versions is imported and renamed to `quota.json.migrated`. Its usage is in no
journal. An aggregate rebuilt from the journals imports that archive again, but the archive holds only the last snapshot
archived, even a corrupt one, so legacy usage that only earlier snapshots held is lost. Routing never waits for the
ledger: it reads an in-memory view, and journal appends, folds and reloads run in the background. The lease is taken and
released with a few small synchronous file calls during a refresh, and shutdown waits up to a second for writes already
in flight. Failures are silent: the ledger is only an approximation, and failed writes are retried on the next refresh.

## Modes and commands

Selecting `router/auto` applies routing decisions by default (**active** mode). Use `/route shadow` to classify and log
decisions without applying them. For new prompts, shadow mode uses the configured baseline and shows the would-be route
in the status line. The default baseline is `openai-codex/gpt-6.2-sol` at medium effort. Tool-call continuations keep
the previously dispatched model when Pi supplies an allowed one, even after switching to shadow mode. Retries in shadow
mode keep the failed model when Pi supplies an allowed one; otherwise they try the baseline.

| Command                       | Effect                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| `/route` or `/route status`   | Mode, pins, last decision, classifier attempts, dropped routes, quota and cooldowns |
| `/route active`               | Apply decisions                                                                     |
| `/route shadow`               | Log decisions without applying them                                                 |
| `/route reset`                | Clear pins and session mode; the next turn starts a new task                        |
| `/route pin <tier\|auto>`     | Force a tier                                                                        |
| `/route effort <level\|auto>` | Prefer an available effort in the selected tier                                     |
| `/route escalate`             | Raise the current task's tier floor by one tier                                     |
| `/route fail`                 | Cool down the last dispatched model so the next turn falls back                     |

`/route status` lists each cooldown in force with its end, reason, backoff streak and start
(`set before start times were kept` for an older hold), and for a group hold when its next probe is due. The
`quota (Pi-sent requests vs budget, rate-limit headers)` line counts only requests Pi processes on this machine sent
against the configured budgets, plus fresh rate-limit headers: it never sees usage from outside Pi. The native meter
lines are the provider's own figures.

An explicit `/route shadow` or `/route active` persists on the session branch. Sessions without a saved mode use the
configured default, including on resume. `/route reset` clears the session override, so the configured mode applies
again.

## Credentials

- `openai-codex`: `/login` with a ChatGPT account (baseline, Codex models and the Luna chat classifier).
- OpenCode: set `OPENCODE_API_KEY`, or log in to **both** `opencode` and `opencode-go`. The same key serves OpenCode Go
  models and the free Jev classifier, which Pi lists under the `opencode` provider.
- `claude-bridge` and `antigravity`: are provided by their own Pi extensions; without credentials their routes are
  skipped. Their usage meters need no credentials of their own (see
  [Claude Code and Antigravity meters](#claude-code-and-antigravity-meters)).
- `github-copilot`: `/login` with GitHub Copilot (`mai-code-2-flash` only).
- `OPENAI_API_KEY` (optional): enables the OpenAI Decisions classifier.

Routes and classifiers without credentials are skipped; `/route status` lists them.

## Artificial Analysis cost weights

Cost data comes from [Artificial Analysis](https://artificialanalysis.ai): the cost to run its Intelligence Index, per
task. In the repository root, put `ARTIFICIAL_ANALYSIS_API_KEY=<your key>` in `.env.artificial-analysis`. The file is
gitignored; keep its permissions at `0600` and do not commit it. If `ARTIFICIAL_ANALYSIS_API_KEY` is already exported,
it takes precedence over the file.

```bash
node scripts/check-artificial-analysis.mjs       # key present? never calls the API
node scripts/fetch-artificial-analysis-costs.mjs # writes data/cost-weights/<UTC date>.json
```

The fetch reads the free `GET /api/v2/language/models/free` list (one request per page, about four; the free tier allows
100 a day) and maps each built-in route to an Artificial Analysis model slug (`ROUTE_SLUGS` in the script). It fails if
a mapped slug disappears and warns when a route has no cost or its intelligence index differs from
[`model-policy.ts`](core/model-policy.ts).

Snapshots are dated so they accumulate over time. They hold **derived weights only**, never Artificial Analysis values:
for each archetype's score band, the band's cheapest route per task gets 1 and every other route is halved for each
rounded doubling of its cost. Bands are normalized independently. `--dry-run` prints the snapshot instead of writing it;
`--date` and `--out-dir` override the file name and folder.

The router loads the newest dated snapshot at startup and applies it in candidate order (step 5) when the decision's
archetype band is in play: new tasks, escalations, effort pins and retries. Compaction (`direct`) requests, tier pins
and out-of-band fallbacks keep position order. Set `"costExponent": 0` to turn cost scoring off everywhere. Higher
values weigh cost more heavily, and an archetype's own `costExponent` overrides the global value for its band. A missing
or unreadable snapshot also falls back to position order.

A pricier route on another provider wins once the cheaper route's quota multiplier falls below `weight ^ exponent`. This
table assumes the 2026-12-13 snapshot, every non-Codex provider unused, and configured openai-codex budgets (see
[Quota tipping](#quota-tipping)). Without budgets or rate-limit headers, Codex never counts as used. It was computed by
scanning Codex use against the shipped routes; the tests assert its shape (the crossover exists, stays crossed, and
`light_edit` crosses before `standard`), not these figures.

| Band         | Exponent | First non-Codex route (weight)               | Takes over at Codex use            |
| ------------ | -------- | -------------------------------------------- | ---------------------------------- |
| `light_edit` | 0.05     | `antigravity/gemini-4-hydrogen:high` (1/4)   | ~21 %                              |
| `standard`   | 0.15     | `antigravity/gemini-4-hydrogen:high` (1/4)   | ~45 %                              |
| `review`     | 0.15     | `antigravity/gemini-4-neon:medium` (1/4)     | ~45 %                              |
| `deep`       | 0.15     | `antigravity/gemini-4-neon:high` (1/4)       | ~45 %                              |
| `trivial`    | 0.15     | `github-copilot/mai-code-2-flash:medium` (1) | starts ahead (0.98 vs 1 on weight) |

Before the Claude and Gemini routes were added, `light_edit` handed over at ~29 % (Kimi K3.1 Pro, 1/8), `standard` at
~83 % (Gemini 4 Argon, 1/16), `deep` at ~86 % (Fable, 1/32) and `review` had no non-Codex route. Gemini 4 Hydrogen and
Neon carry higher cost weights (1/4) than those routes, so they take over sooner. The global exponent was also lowered
from 0.5 to 0.15, which moves the `standard`, `review` and `deep` handover from ~72 % to ~45 %; `light_edit` has its own
exponent and is unaffected. `claude-bridge` routes weigh 1/4 or less in every band and only win once cheaper routes are
tapped out.

## Built-in routes and exclusions

Scores are Artificial Analysis Intelligence Index integers for the exact model and effort. Efforts follow what each
provider accepts: Pi's catalog for `openai-codex`, `opencode-go`, `opencode`, `github-copilot` and (for `claude-bridge`)
Anthropic's models, and the antigravity bridge's model list for `antigravity` (Hydrogen and Neon: low to xhigh; Carbon:
low to high). Artificial Analysis' bare slug is the model's top effort. `github-copilot/mai-code-2-flash` is placed
manually at `gpt-6-luna` intelligence (10 at `low`, 18 at `medium`) with a ~2 % cost-weight edge over Luna. The route
table has no copy of these scores in the tests: they check invariants (every provider has a quota group, every in-band
route has a cost weight, no stale weights, efforts are supported, higher efforts never score lower).

`claude-bridge`, `antigravity` and `github-copilot` have default quota groups so their usage is attributed, but no
assumed budgets. GitHub Copilot has no native usage meter in the router.

Scoped models that are deliberately **not** routed:

| Model                                                     | Reason                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------- |
| `kimi-k3`, `claude-opus-4-6`                              | No Artificial Analysis Intelligence Index score to rank them by       |
| `gemini-pro-orchestrator`, `gemini-pro-orchestrator-neon` | No score                                                              |
| `opencode` free models, `*-contributor` models            | Free-tier or data-sharing terms are unsuitable for unattended routing |
| `nemotron-3.5-*`, `minimax-m3`, `deepseek-v4-pro`         | Weak, and beaten by routed models at the same score                   |
| `qwen3.8-flash`                                           | Artificial Analysis lists only `qwen3-8-flash-next`; unclear match    |
| Other `github-copilot` models                             | Excluded for now; only `mai-code-2-flash` is routed                   |

## Configuration

Settings merge in this order: built-in defaults < `~/.pi/agent/router.json` < `<project>/.pi/router.json` <
`PI_ROUTER_MODE`, `PI_ROUTER_TELEMETRY_PATH`. The `PI_ROUTER_OPENCODE_USAGE=1` and `PI_ROUTER_CODEX_USAGE=1` opt-ins and
the `PI_ROUTER_ANTIGRAVITY_USAGE=0` opt-out are separate from these settings. Invalid values are ignored with a warning.
Tier lists replace the default list for that tier.

```json
{
  "mode": "active",
  "openCodeUsagePollMs": 60000,
  "codexUsagePollMs": 60000,
  "claudeBridgeUsage": true,
  "antigravityUsagePollMs": 60000,
  "baseline": { "provider": "openai-codex", "modelId": "gpt-6.2-sol", "effort": "medium" },
  "tiers": {
    "high": [
      { "provider": "openai-codex", "modelId": "gpt-6.2-sol", "effort": "max", "relativeIntelligence": 57 },
      { "provider": "openai-codex", "modelId": "gpt-6.2-astra", "effort": "xhigh", "relativeIntelligence": 62 }
    ]
  },
  "archetypes": {
    "review": { "tier": "high", "effort": "high", "intelligenceRange": [57, 62] },
    "light_edit": { "tier": "low", "effort": "medium", "costExponent": 0.1 }
  },
  "quotaGroups": {
    "opencode-go": { "providers": ["opencode-go"], "budgets": { "fiveHour": 300, "week": 3000 } }
  },
  "providerKinds": { "my-gateway": "reseller" },
  "modelWeights": { "opencode-go/kimi-k3.1-pro": 3 },
  "costExponent": 0.15
}
```

Custom tier entries can omit `relativeIntelligence`. Unscored routes are not filtered by the score range and retain
legacy effort overrides, clamped to an effort Pi supports for the model. A scored entry always uses its configured
effort. An archetype override can optionally replace the inclusive `intelligenceRange` and its `costExponent`; changing
a range doesn't move custom tier entries.

## Telemetry

Each decision, outcome and cooldown is appended to `~/.pi/agent/router/events.jsonl` (no prompt or response text). A
failed or slow (> 250 ms) write switches active mode back to shadow.

## Test

```bash
node --test extensions/router/*.test.mjs extensions/router/*/*.test.mjs
```
