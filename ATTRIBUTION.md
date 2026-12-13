# Attribution

## Model router (`extensions/router`)

This section supersedes, for the router only, the "router … intentionally not adopted" notes in the subagent context
mode and npm packaging sections below: a simplified router is now adopted from the sources listed here.

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout) `extensions/router/` and
  `specs/routing-layer/`
- Revision reviewed:
  [`1453faf`](https://github.com/nigel-upstart/pi-buildout/commit/1453fafc11158421bb5ad46e91f1ff33cd662b41)
- License: MIT (Copyright 2026 Nigel Stuke); the root `LICENSE` preserves the notice.

Copied and modified code: the continuation, discontinuity and same-task-operation regexes and the plan-then-implement
rule of `deterministicBoundaryGate` (`core/lease.ts`); the provider quota-exhaustion error pattern (`core/fallback.ts`);
the significant-reusable-cache threshold and the "cache resists a marginal task switch" rule; and the bounded,
newest-first session synopsis (`core/synopsis.ts`, reduced to goals, outcomes, files and failed tools). Adapted ideas:
an LLM classifier that only extracts task features while deterministic code maps them to an archetype and route;
per-task leases with hard boundaries; a fresh-task classifier failure keeping the current route; the reconciliation rule
that a switch must beat its cache-switch penalty; shadow/active modes with a `/route` command; JSONL telemetry without
prompt text that drops to shadow on write failure; and a Pi contract canary test. Not adopted: the twenty-field feature
schema and twelve archetypes (reduced to seven features and six archetypes), code-defined model policies and
evidence/telemetry-learned ranking, secondary cross-vendor classifier reconciliation, reviewer sessions, plan
validators, the safety-policy layer, prompt profiles and system-prompt compilation, xstate, OpenTelemetry spans,
endpoint health probes, the `off` mode, and private packaging.

- Source: [`alexei-led/pi-model-router`](https://github.com/alexei-led/pi-model-router)
- Revision reviewed:
  [`04a24b0`](https://github.com/alexei-led/pi-model-router/commit/04a24b09c3041d35cc805ecf819a06843b6c120f)
- License: MIT

Conceptual inspiration only, no code copied: explicit capability tiers bound to ordered fallback lists; the switch-cost
horizon comparison (stay warm versus one cold request plus warm requests on the target); effort-only changes keeping the
prompt cache; quota-group holds driven by `retry-after`; repeated-failure escalation keyed by a normalized error
signature after an intervening edit. Not adopted: the custom provider wrapper, the tier × activity × phase matrix,
advisor probability-mass selection, per-request background advice, session budget caps and inline prompt keywords.

- Source: [`mraghakhani/pi-triage-router`](https://github.com/mraghakhani/pi-triage-router)
- Revision reviewed:
  [`7e93e36`](https://github.com/mraghakhani/pi-triage-router/commit/7e93e36af34bf1e5414a32a2aac8d053307cf976)
- License: MIT

Conceptual inspiration only, no code copied: routing through Pi's virtual-model `route()` hook, one pure decision
function returning a reason code, sending `direct` (compaction) requests to the cheapest model, and context-window
eligibility. Not adopted: the local ONNX classifier, benchmark/price scoring, OpenRouter price caches and the dashboard.

- Source: [`green-dalii/pi-shift-router`](https://github.com/green-dalii/pi-shift-router)
- Revision reviewed:
  [`ee8b627`](https://github.com/green-dalii/pi-shift-router/commit/ee8b627eafb045e080814a04e068c97ab52b240a)
- License: MIT

Conceptual inspiration only, no code copied: the expected-value escalation threshold θ = 1/R; treating low-confidence or
missing classifier answers as a hold; asymmetric stickiness (up immediately, down only after consecutive decisive lower
decisions); blocking downgrades while the prompt cache is warm; and exponential cooldowns (×4) cleared by a successful
response, starting 4xx failures further up the ladder. Changed here: the cap is one week instead of six hours, because
providers enforce weekly limits. Not adopted: the eco/default/sport presets (R is fixed at 3), event-driven `setModel`
switching, the two-tier fast/smart model, orchestration mode, acceptance audits, savings reports and session profiles.

- Pi virtual models and classifiers: `@earendil-works/pi-coding-agent` 1.6.0 `docs/virtual-models.md` and
  `examples/extensions/jev-router.ts` (MIT) informed the `route()` reason handling; no example code was copied.
- OpenAI Decisions API guide: <https://developers.openai.com/api/docs/guides/decisions> informed the classifier chain.

## Artificial Analysis credential check and cost weights

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout), MIT.
- Revision reviewed:
  [`302ead7`](https://github.com/nigel-upstart/pi-buildout/commit/302ead7b293367753e90e8e9d60d59cf2d8dfc93).

The fork's standalone router evidence scripts were reviewed for CLI conventions only. No fork code, endpoint probes,
benchmark data, or evidence-generation logic was adopted.

- Data source: [Artificial Analysis](https://artificialanalysis.ai) Data API V2, free tier,
  `GET https://artificialanalysis.ai/api/v2/language/models/free`, documented at
  <https://artificialanalysis.ai/data-api/docs> (reviewed 2026-12-06, Intelligence Index version 5).
- Terms: free-tier data is for internal use with attribution
  ([Terms of Use](https://artificialanalysis.ai/terms-of-use)).

`scripts/fetch-artificial-analysis-costs.mjs` reads
`artificial_analysis_intelligence_index_cost.cost_per_task.total_cost` and the intelligence index. The integer
Intelligence Index score of each built-in route is committed as its `relativeIntelligence` in
`extensions/router/core/model-policy.ts`; the script warns when a score drifts. The committed
`extensions/router/data/cost-weights/*.json` files contain only weights derived from cost per task: normalized within
each archetype band and rounded to powers of two. The router (`core/cost-weights.ts`, `rankTier` in `core/decide.ts`)
applies them as a base score before the quota multiplier inside each archetype band. No absolute cost values (only
coarse power-of-two ratios within each band), pricing, performance or benchmark fields are committed or used. No
Artificial Analysis code or client library was used.

## OpenCode Go usage polling

- Source: [OpenCode Go API documentation](https://opencode.ai/docs/console/go/#usage), reviewed November 2026;
  documentation license not verified. Used the published endpoint, bearer authentication, and three-meter response
  contract. The Console MCP `get_usage` schema was reviewed but not adopted because it reports spend rather than Go
  allowance. No OpenCode code or documentation text was copied.
- Source: [Pi 1.6.0](https://github.com/earendil-works/pi/tree/faac585884ae2c013a6b1400f3e9e77f10b34bac) (MIT). The
  bundled model registry, provider composer, and built-in Go provider were reviewed for auth precedence and safe
  metadata reads. Both model-level and provider-only request auth can resolve synchronous `!command` headers. The poller
  requires explicit opt-in and uses Pi's auth-status metadata with the native `OPENCODE_API_KEY` or the plain Go API key
  in Pi's `auth.json`. The stored credential path and record format were verified against Pi's auth storage; no
  resolver, lock-management, or OAuth code was adopted, and no custom headers are forwarded. The complete GPT-6 Luna
  entry from `pi-ai` 1.6.0's `dist/providers/data/opencode-go.json` is copied as a frozen regression fixture in
  `opencode-usage.test.mjs`; no other Pi catalog data or implementation code was copied.

## ChatGPT/Codex subscription usage polling

- Source: the Codex CLI's own `GET https://chatgpt.com/backend-api/wham/usage` call, which OpenAI does not document. The
  request and response contract (bearer token plus `ChatGPT-Account-Id`; `rate_limit.primary_window` and
  `secondary_window` with `used_percent` and `reset_at`; `allowed` and `limit_reached`; a window that may be `null`
  depending on plan) was learned from three community write-ups, none of which was copied, and checked against one real
  response from the maintainer's account:
  [monperrus's unofficial reference gist](https://gist.github.com/monperrus/21dc7d85ea518dc2a66606006d356b5b) (license
  not stated), [steipete/CodexBar `docs/codex.md`](https://github.com/steipete/codexbar/blob/main/docs/codex.md) (MIT,
  revision not pinned) and [PaceBar's Codex notes](https://pacebar.io/docs/providers/codex) (license not verified).
  Conceptual inspiration only; no code or documentation text was copied, and the token-refresh flow they describe was
  intentionally not adopted: the router never refreshes or writes the login, and only forwards a non-expired access
  token that Pi has already stored.
- Source: [Pi 1.6.0](https://github.com/earendil-works/pi/tree/faac585884ae2c013a6b1400f3e9e77f10b34bac) (MIT). The
  stored `openai-codex` OAuth record shape (`access`, `expires`, `accountId`) in `auth.json` was verified against a
  local Pi installation. No Pi code was copied.

## Published-package skills smoke tests

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout)
- Revisions reviewed:
  [`bbde93f`](https://github.com/nigel-upstart/pi-buildout/commit/bbde93ff33bfc942715f886a6d901df3fc6427b7) and
  [`3d16277`](https://github.com/nigel-upstart/pi-buildout/commit/3d162774f9ec7d38decd8816c1aa3d3d1277de39)
- License: MIT (Copyright 2026 Nigel Stuke); the root `LICENSE` preserves the notice.

Adapted the fork's test design: run the applied-dispatch checks against Pi 1.6.0, exercise both bundled entrypoints, and
validate baseline manifests before inspecting the fixture. No fork code was copied: the local tests use the actual npm
package for CLI and RPC instead of reconstructing the entrypoints with stubs. The fork's candidate discovery, single-job
regeneration, generated artifacts, and release tooling were not adopted.

## Checkout trust and skill path identity

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout)
- Revision reviewed:
  [`dc102aa`](https://github.com/nigel-upstart/pi-buildout/commit/dc102aa22b5fb616b4e3b014e08b2fc67dc527e2)
- License: MIT (Copyright 2026 Nigel Stuke); the root `LICENSE` preserves the notice.

Adapted the fork's checkout trust gate, Windows tilde detection, and reuse of resolved paths for persisted and session
mutations. Copied and adapted the targeted regression tests. The rest of the fork's portable-path implementation,
version selection, and generated patches were not imported; the artifacts and migrations were built from local states.

## Patch builder Git isolation

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout)
- Revisions reviewed:
  [`6b9d053`](https://github.com/nigel-upstart/pi-buildout/commit/6b9d053d2d16d3c1a68d52054b4498e80af137f1) and
  [`83ef752`](https://github.com/nigel-upstart/pi-buildout/commit/83ef752ab224574b01b780ebfe9c30dff867e4f3)
- License: MIT (Copyright 2026 Nigel Stuke); the root `LICENSE` preserves the notice.

Adapted the fork's empty hook directory and explicit `a/` and `b/` diff prefixes in `scripts/build-pi-patch.mjs`. The
regression test reuses the fork's Git-serialized hook path containing `#`, with a separate fixture process. The fork's
patch artifacts, version selection, and release tooling were not adopted.

## Automatic subagent completion delivery

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout), revision
  [`1453fafc11158421bb5ad46e91f1ff33cd662b41`](https://github.com/nigel-upstart/pi-buildout/pull/168) (#168), MIT
  (Copyright 2026 Nigel Stuke; notice preserved in `LICENSE`).
- Design reference: [`earendil-works/pi`](https://github.com/earendil-works/pi), `packages/durable` v1.0.0
  (`a13d35a742c6ef8462812a28fbe1d8c8b7431c32`), MIT. Owner edges and subtree-idle waits were conceptual inspiration;
  Pi's RPC extension-UI `setStatus` and event ordering were API references only.

Copied and adapted the fork's background result watchers, notification and consumption behavior, lineage and
subtree-idle tracking, docs, and tests. No Pi durable code, persistence, replay, router integration, or fork-specific
release settings were imported. Later local fixes are not from the fork: settlement rechecked after refresh, handled
prompt dispositions (an idle handled prompt keeps the previous answer), retried descendant confirmation, and releasing a
delivered result on its own `message_start` or, if it was dropped before settlement, at `agent_settled`.

## Generic subagent signaling

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout), revision
  [`78234ea69545cb690098de05271904ca7e2817bc`](https://github.com/nigel-upstart/pi-buildout/pull/142) (#142), MIT
  (Copyright 2026 Nigel Stuke; notice preserved in `LICENSE`).
- Protocol reference: [`tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents), MIT, v0.22.0
  (`85a704cb8f35c96c0cabfa665b572bab296942e5`) and snapshot `ca93a5247e72e7053fcd10bea7125d6c4205f949`.

Copied and adapted the fork's compatible protocol-2 ping/spawn/consume/stop handlers, isolated launch and bundled model
validation, cancellation and terminal publication, docs, and tests. This is protocol compatibility, not copied tintinweb
code. Pi's CLI, event bus, and bundled model catalog were API references only. Preserved the local pinned real-Pi
fixture; no router consumer, profile or workflow management, scheduling, or worktree code was imported.

## Subagent wait results

- Source: [`nigel-upstart/pi-buildout`](https://github.com/nigel-upstart/pi-buildout), revision
  [`722d0416f7ab30834621665f32ca3f1f87f5cd88`](https://github.com/nigel-upstart/pi-buildout/pull/136) (#136).
- License: MIT (Copyright 2026 Nigel Stuke); the root `LICENSE` preserves the notice.

Copied and adapted the final-answer RPC tracking, wait result shaping, documentation, and regression tests. Pi's
published 1.3.0 agent-session, RPC mode, and agent-loop code informed the original queue recovery design: queued user
messages start before their assistant response, and request-owned markers match that boundary. No Pi queue or scheduling
code was copied. Fork package metadata, release tests, and router changes were not imported.

## Subagent context modes from `nigel-upstart/pi-buildout`

- Source: `nigel-upstart/pi-buildout`
- Canonical repository: <https://github.com/nigel-upstart/pi-buildout>
- Revision ported: `fe4e325a22cb4489b1c7083b84c5dcf6c79e3f55` (#138)
- License declared by the source: MIT (Copyright 2026 Nigel Stuke)

Copied code: the optional `contextMode` parameter, task-only creation path, mode metadata, documentation, and regression
tests in `extensions/subagents`. The default `task_compacted` behavior is preserved; `none` skips parent conversation
access and compaction without changing filesystem, credential, project-instruction, skill, or extension inheritance.

The fork's router and OpenTelemetry extensions, generic signaling protocol, final-only wait behavior, newer Pi patch
sets, internal release packaging, and dependency overrides were intentionally not adopted. This is a direct code port,
not solely conceptual inspiration; the repository's existing MIT notice covers the copied material.

## Public npm packaging and release automation

- Source: `nigel-upstart/pi-buildout`
- Canonical URL: <https://github.com/nigel-upstart/pi-buildout>
- Revision reviewed: `5ed4c390ee13fd8c491d964008cf37b459b621d9`
- Declared license: MIT (Nigel Stuke, 2026); the root `LICENSE` preserves that notice.

The separate per-extension package directories, explicit Pi entrypoints, host-provided peer dependencies, minimal
`prepack` staging, inclusion of license/attribution files, and separate patch-only CLI were informed by the fork's
`packages/`, `scripts/stage-release-package.mjs`, and package tests. The staging helper structure and portions of the
archive assertions are modified adaptations of that MIT-licensed code, reduced to this repository's extension set and
installer; the root `LICENSE` preserves its notice. Public manifests and version-driven release planning/publishing
logic are authored here. No router, OTel, telemetry defaults, private package names, CodeArtifact endpoints, AWS
credentials, internal documentation, or manual-only alpha-release restriction are adopted.

- Pi package documentation: <https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md>
  (installed `@earendil-works/pi-coding-agent@1.3.0`; MIT).
- npm trusted publishing guidance: <https://docs.npmjs.com/trusted-publishers/>
- GitHub Actions concurrency guidance:
  <https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency>

These documentation sources informed explicit resource manifests, runtime/host dependency separation, npm OIDC
permissions and provenance, and queued non-cancelling release runs. Their prose and example workflows were not copied;
the workflow extends this repository's existing quality gate. Token-based publishing, git-tag-triggered releases, and Pi
runtime patching during npm installation were intentionally not adopted.

## Subagent implementations

The subagent extension in [`extensions/subagents`](extensions/subagents) was informed by the two implementations
identified by the project owner. The implementation in this repository is original code, but it deliberately carries
forward architectural ideas and operational lessons from both projects.

## `nicobailon/pi-subagents`

- Repository: <https://github.com/nicobailon/pi-subagents>
- Initial revision reviewed: `315e1eb1482c4ac2d912a8d95aac4287dc7e60ac`
- Latest revision reviewed: `1b64c35cc221a23a5b8293deb108a30c0646f520` (`0.48.0` plus unreleased changes)
- License declared by its package: MIT

Ideas and lessons used:

- Treat a subagent as a separate Pi process and session rather than an in-process prompt persona.
- Keep asynchronous child work observable through structured state and transcript tails.
- Expose explicit lifecycle controls for status inspection, steering, interruption, and stopping.
- Bound child protocol and diagnostic output so a malformed or noisy child cannot grow parent memory without limit.
- Make recursive delegation safe by scoping child registries and controls to a parent/child tree rather than a global
  fleet.
- Validate model choices against Pi's live model registry and preserve a clear fallback path.
- Clean up child processes and extension-owned resources during Pi session shutdown/reload.
- Keep the child JSONL protocol bounded while allowing Pi-sized resized-image events; this repository uses a 16 MiB
  per-line ceiling.
- Sanitize child-controlled transcript and diagnostic text before terminal rendering while retaining the original
  bounded text in the model-facing tool result.

We intentionally did **not** reproduce its agent profiles, chain/parallel workflow engine, intercom/supervisor channel,
watchdog, artifact protocol, slash-command suite, or TUI fleet. This extension stays between that feature-rich design
and a one-shot runner.

## `elpapi42/pi-minimal-subagent`

- Repository: <https://github.com/elpapi42/pi-minimal-subagent>
- Local revision reviewed: `4c847a37b7d675470a8c5eb50d736d11ceac910a`
- License declared by its package: MIT

Ideas and lessons used:

- Keep the model-facing surface centered on one small `subagent` tool.
- Let ordinary natural-language requests cause the parent model to delegate; do not require a special slash workflow.
- Launch child Pi with normal extension/resource discovery by default so configured tools and integrations remain
  available.
- Resolve the Pi executable robustly when Pi is running either as a standalone executable or through Node.
- Use process isolation and propagate shutdown/abort behavior instead of sharing an agent session object.
- Keep task dispatch simple and avoid requiring named role/persona files.

We extended that minimal shape with persistent RPC children, task-targeted context compaction, automatic model/effort
classification, direct-child spying and control, and recursive child creation.

## `tintinweb/pi-subagents`

- Repository: <https://github.com/tintinweb/pi-subagents>
- Initial revision reviewed: `c161865a0e8ca12f406041c263ea6c2ca35c74d5` (`0.14.1`)
- Latest revision reviewed: `4cc473855c2af4f12873c01dad130dd0b3d52639` (`0.15.1`)
- License: MIT

This package was reviewed after the initial implementation as a source of possible follow-up ideas. The review
considered its in-process SDK sessions, background concurrency queue, graceful turn limits, result/steering tools,
conversation viewer, context-usage statistics, compact tool-description mode, model-scope guardrail, and resumable
sessions.

Follow-up work adopted three conceptual patterns: explicit, bounded result waiting; richer inspection statistics
(tokens, cost, context utilization, compactions, and active tool); and treating an output-limit stop with no assistant
text as a failed child run rather than a successful empty result. They were implemented as original code inside the
existing single-tool RPC design. No tintinweb code was copied or modified. Major pieces intentionally not adopted
included named/default agent types, custom agent frontmatter, proactive completion notifications, FleetView/widget UI,
scheduling, event-bus RPC, persistent memory, worktree isolation, skill preloading, and its three-tool Claude
Code-compatible surface. The signaling and completion-delivery backports above later adopted a limited event-bus RPC
subset and proactive notifications.

## Pi 1.6.0 `/skills` runtime patch (retired)

- Source: `@earendil-works/pi-coding-agent@1.6.0` (MIT)
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `faac585884ae2c013a6b1400f3e9e77f10b34bac` (`v1.6.0`)

The 1.6.0 integration patch, retired when the supported floor moved to Pi 1.9.0, adapted the existing seam to Pi's 1.6.0
TypeScript sources and skill documentation, including the changed model-resolver import context in `main.ts`. It reused
this repository's shared skill management and CLI/RPC wrappers. The generated patch contained edits to upstream runtime
files and docs; it did not vendor the upstream tree, adopt Pi's auto-loading policy, or rebuild its bundled chunks.

## Pi 1.9.0 and 1.9.1 `/skills` runtime patches

- Sources: `@earendil-works/pi-coding-agent@1.9.0` and `@earendil-works/pi-coding-agent@1.9.1` (MIT)
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revisions reviewed: `1a6ac0bd5f435e21e35f1f9314ac24765664820d` (`v1.9.0`) and
  `85d8aa1104042064da11f68c1f77cbd931dbb769` (`v1.9.1`)
- Inputs: each release's source archive verified against its published `SHA256SUMS`; npm tarballs pinned by SHA-256 and
  registry integrity
- Ported from: `nigel-upstart/pi-buildout`, <https://github.com/nigel-upstart/pi-buildout>, at
  `2a2b37bfef84bf83a1d4db63cfcd435ded58598d` (PR #198, which builds on that fork's Pi 1.7.0 and 1.8.0 ports in #176 and
  #192); MIT (Copyright 2026 Nigel Stuke)

The 1.9.0 and 1.9.1 integration patches are modified code from the fork: their edits to Pi's loader, project trust
resolver, command registration, CLI and TUI dispatch, and skills guide are copied unchanged, and those edits are in turn
modified Pi 1.9.x source. They count checkout-relative repository activations as trust-requiring resources, keep
implicitly granted trust from activating them, refuse to save implicit trust on reload when a repository activation is
or could later become checkout-relative, and bind interactive `/skills` results to the issuing session. This repository
later dropped the fork's implicit-trust restrictions so repository-relative skills follow Pi's normal project trust: a
trusted project activates them however its trust was reached, and a reload saves a session's implicit trust when they
appear, as upstream does for other project resources. The shared overlay also dropped the fork's `includePotential`
option. The CLI/RPC wrappers are the existing replacements from this repository.

The fork applies its 1.7.0+ skill-management changes as a version-local diff to the copied overlay inside each
integration patch. This port instead moves that logic into the shared `pi-overlay/skill-management-core.ts` and
`skill-management.ts`, with the same behavior (literal saved paths, empty- and invalid-path diagnostics, exact-spelling
removal of unresolvable entries, `hasRepositoryRelativeSkills`, and `isCurrentSession`), refactored to pass this
repository's lint and complexity gates and covered by new unit tests. The fork's `projectTrustIsImplicit` input was
ported and later removed with the implicit-trust restrictions. Not adopted from the fork: its Pi 1.7.0 and 1.8.0
patches, its narrower project-trust resolution for `pi skills add` (`commandNeedsProjectTrust`), its retry of a relative
repository removal against the checkout root (this repository resolves relative operands against the working directory),
its multi-version test harness and release packaging changes, and its other extensions. The repository's MIT `LICENSE`
now also carries Pi's copyright notices for the Pi-derived patches.

## Pi 1.10.0 `/skills` runtime patch

- Source: `@earendil-works/pi-coding-agent@1.10.0` (MIT)
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `23b38e60d3506a7fefc2b31db65e680f4d7a8350` (`v1.10.0`)
- Inputs: the release source archive verified against its published `SHA256SUMS`; the npm tarball pinned by SHA-256 and
  registry integrity

The 1.10.0 integration patch is the 1.9.1 integration patch rebased onto Pi 1.10.0 source. Its added and removed lines
are unchanged, so it is likewise modified fork code (see the 1.9.x section above) and modified Pi source; only hunk
offsets moved, around upstream's context-file deduplication change in `resource-loader.ts` and its disabled Radius intro
in `interactive-mode.ts`. The fork has no Pi 1.10.0 patch. The CLI/RPC wrappers are the existing replacements from this
repository.

## Pi `/skills` TypeScript overlay

- Source: `@earendil-works/pi-coding-agent@1.0.3`, `@earendil-works/pi-coding-agent@1.0.4`,
  `@earendil-works/pi-coding-agent@1.1.0`, `@earendil-works/pi-coding-agent@1.3.0`, and
  `@earendil-works/pi-coding-agent@1.4.0`
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revisions reviewed: `d78dc83d633229d12f8b79631384c4c2717c399f` (`v1.0.3`) and
  `7c10bd4337495ee613f2224843ecdf349b80d1df` (`v1.0.4`), taken from the npm registry's `gitHead`; and
  `abe508e1b89912adde45528136c3221eb69acdd7` (`v1.1.0`), `71023aec1546d6d677a65669c5665c0927ce0dd0` (`v1.3.0`), and
  `4a080252f06caf63a525d7873c5d94d3c23887e0` (`v1.4.0`), the commits the release tags point to, because the registry
  publishes no `gitHead` for those releases
- Source acquired from the 1.0.3, 1.0.4, 1.1.0, 1.3.0, and 1.4.0 release archives and verified against each release's
  published `SHA256SUMS`
- License declared by the package: MIT

[`pi-overlay`](pi-overlay) is the authored form of the `/skills` runtime patch; the artifacts under
`patches/pi-<version>/` are generated from it. Patches for Pi releases before 1.9.0, the minimum supported release, are
retired and no longer retained; their sections above record the upstream sources they were derived from.

`pi-overlay/skill-management-core.ts` and `pi-overlay/skill-management.ts` are original code for this repository. They
are a TypeScript reimplementation of the `dist/core/skill-management.js` previously authored here as JavaScript,
informed by Pi's resource-loading and command conventions rather than copied from an upstream file. They additionally
absorb logic that earlier versions of the patch inlined into upstream files, so those files now receive only imports and
call sites.

The persisted-skill lock in `pi-overlay/skill-management-core.ts` (`acquireSkillConfigLock` and `withSkillConfigLock`)
is a modified adaptation of the `acquireTrustLockSync` and `withTrustFileLock` pattern in Pi's MIT-licensed
`src/core/trust-manager.ts`: a synchronous `proper-lockfile` lock on a sibling `.lock` path, retried only on `ELOCKED`,
and released in `finally`. It differs by waiting with `Atomics.wait` instead of busy-spinning, allowing more attempts,
and reporting rather than throwing a failed release so the update's own result or error is preserved. The shell binds
Pi's existing `proper-lockfile` dependency; no new upstream dependency is introduced.

`pi-overlay/versions/<version>/integration.patch` is a modified-code patch against Pi's MIT-licensed TypeScript sources:
`src/core/resource-loader.ts`, `src/core/slash-commands.ts`, `src/main.ts`, `src/modes/interactive/interactive-mode.ts`,
`docs/skills.md`, and, from Pi 1.9.0, `src/core/project-trust.ts`. Its unchanged context and modified lines derive from
the MIT-licensed Pi package. Directory scope is original overlay logic; it reuses Pi's existing path order and
`loadSkills` behavior (first name wins and symlink aliases of an already-loaded skill are skipped). In the retained
releases, Pi's `src/main.ts` passes `--skill` as `additionalSkillPaths`; the overlay preserves upstream's placement of
those paths after the primary list. It does not adopt a new collision policy or copy the loader implementation. Pi 1.6.0
(`faac585884ae2c013a6b1400f3e9e77f10b34bac`, MIT) also confirms the boundary used for session activation:
`additionalSkillPaths` accepts already resolved paths, and ordinary resource paths use Pi's existing `resolvePath`. The
overlay passes the validated path without adding another expansion step or copying the upstream resolver. Pi 1.6.0's
`src/core/skills.ts` checks `.md` on the supplied path for individual files, even after following a symlink for `stat`.
The overlay keeps that spelling when a canonical spelling would lose the suffix, and prevents an unusable persisted
spelling from shadowing it in Pi's canonical path merge. It does not copy the skill-loading or path-merge code. The
retained Pi 1.9.0, 1.9.1, and 1.10.0 releases (`v1.9.0`, `v1.9.1`, and `v1.10.0`, MIT) likewise use the supplied file's
directory as the skill base and as the fallback name. The overlay also retains validated Markdown-to-Markdown aliases so
those values survive reload; no upstream loader code was copied for this change.

[CodeRabbit's review of `0e2e02d`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6312751971)
identified two metadata-discovery cases: legacy trace lines before the worktree-required error, and a working directory
replaced between discovery probes. The overlay reuses its own diagnostic parser and compares directory identities before
remote lookup. No review code, scripts, or automated fixes were adopted; no license was declared in the review.

[CodeRabbit's follow-up on `4c0ceedd`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6315161721)
identified the older-Git test difference, a temporary metadata redirect, and variable expansion in generated home paths.
The overlay gates rootless paths on canonical containment, exercises the fallback deterministically, and keeps stable
alias spellings. The review informed behavior and tests only; no review code or scripts were copied.

[CodeRabbit's review of `b2e685a7`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6315411338)
identified inconsistent Windows test paths and proposed collecting Git metadata before querying the worktree. The
implementation incorporates that ordering into the existing framed probe. No review code or scripts were adopted.

[CodeRabbit's review of `21d40526`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6315926367)
identified alias reload behavior, ambiguity in literal removal, a saved path disappearing during comparison, and
inherited Git trace and fixture date interference. The implementation preserves Markdown alias spellings, distinguishes
removal operands, and isolates strict Git probes and fixture commits. No review code or scripts were copied.

[CodeRabbit's review of `9e0e0db8`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6316175301)
identified remaining setup tracing, a redundant filesystem lookup, and ambiguous exact-spelling removal. It also
identified that Pi 1.10.0's MIT-licensed `package-manager.ts` admits explicitly listed manifest files before
`resource-loader.ts` deduplicates them. The overlay preserves loadable order and applies its existing Markdown alias
preference to the combined CLI and persisted list. The implementation did not copy the review's code or Pi's package or
merge machinery.

[CodeRabbit's review of `9d2b932`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6316486504)
identified explicit Markdown paths shadowed by inactive spellings, loss of checkout-relative identity for paths with a
literal dollar, ambiguous removal hints, inherited Git fixture dates, and implicit trust writes for suppressed skills.
The overlay includes explicit and session skill paths in the existing alias selection, retains checkout-relative
identity, uses exact removal hints for colliding modes, and restricts reload trust writes; fixture commits ignore
inherited dates. The review informed behavior and tests only; no review code or scripts were copied.

[CodeRabbit's review of `a1fef05`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6316776443)
identified reload trust depending on the current variable values, a new literal activation being treated as an expanding
duplicate, and one inaccessible path aborting the active listing. The overlay checks potentially relative entries before
persisting trust under `--no-skills`, preserves the distinct literal activation, and offers exact removal when listing
cannot verify a path. The review informed behavior and tests only; no code or scripts were copied.

[CodeRabbit's review of `8b24481`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6317019864)
identified reverse-order activation deduplication, removal blocked by an unrelated inaccessible path, and reload trust
writes when the repository configuration cannot be read. The overlay preserves literal and variable-based activations in
either insertion order, skips unverifiable entries during ordinary removal, and blocks implicit trust under
`--no-skills` when the configuration could not be read. No review code or scripts were copied.

[CodeRabbit's review of `b2438d8`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6317313358)
identified Git ref tracing in strict probes, ambiguous raw removal when a competing expansion cannot be verified, fixed
activations deduplicated against variable-based ones, and catalog additions looking up unrelated saved paths. The
overlay suppresses ref tracing, checks raw ambiguity before stored lookups, distinguishes fixed and expanding paths, and
compares catalog names without path lookups. The review informed behavior and tests only; no code was copied.

[CodeRabbit's review of `24e2d64`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6317702858)
identified performance tracing breaking strict Git diagnostics and ordinary removal conflating fixed and variable-based
activations. The overlay suppresses performance tracing, preserves the other expansion class on removal, and lists exact
selectors for overlapping entries. The review informed behavior and tests only; no code was copied.

[CodeRabbit's review of `3744ba2`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6318153258)
identified additions blocked by an unrelated inaccessible saved path and distinct variable spellings being deduplicated
when they point to the same file. The overlay skips unverifiable saved rows during deduplication, retains distinct
variable spellings, and makes ambiguous removal fail safely. The review informed behavior and tests only; no code was
copied.

[CodeRabbit's review of `c759abc`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6318358011)
identified shell-specific quoting, in-base literal-dollar directory persistence, malformed directory configuration
hiding other scopes, and path-based removal hints changing meaning when variables change. The overlay uses labeled shell
commands, stores in-base literal paths relative to the base, warns without hiding other scopes, and prints exact
selectors for expanding directory entries. The review informed behavior and tests only; no code was copied.

[CodeRabbit's review of `75bfdead`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6318628947)
identified two more PowerShell single-quote characters and a literal directory removal hint that could be reinterpreted
when a variable was set after listing. The overlay adds the two characters to its existing quoting rule and uses exact
selectors for directory entries containing variable syntax in either mode. The review informed behavior and tests; its
suggested verified-URL fallback and probe code were not adopted.

[CodeRabbit's full review of `d0a549db`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6319094398)
identified lock-time changes to directory activations, aliases that change a skill's fallback name, non-Markdown
spellings shadowing usable files, unstable removal hints, ambiguous Git failures in the trust guard, Windows
drive-relative URL spellings, and fixture config leakage on older Git. The overlay revalidates directory adds before
saving, preserves in-base aliases, prefers usable Markdown spellings without moving directories, lists exact selectors
where expansion can change removal, and applies strict Git discovery only to the potential trust check. The Git fixtures
isolate both user config roots. The review and Pi's published loader behavior informed these changes and tests; no
review code, automated fixes, or loader implementation was copied. No license was declared in the review.

[CodeRabbit's full review of `fd64148b`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6319326631)
identified inconclusive startup trust discovery, a collision in legacy local repository keys, checkout aliases that
could lose their trust gate or removal identity, and Git fixture gaps. The overlay now distinguishes unknown trust
discovery from absence, keeps anchored legacy entries but refuses ambiguous relative writes, preserves directory alias
names, rechecks canonical identity under the directory lock, and avoids broad alias removal. The review informed
behavior and tests; no review code or automated fixes were copied. No license was declared in the review.

[CodeRabbit's full review of `420a9cb6`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6319550578)
identified dash-prefixed remote names, ambiguity between remote and legacy-local keys, anchored variable entries in bare
repos, directory aliases and case-sensitive target checks, exact global removal operands, and fixture assumptions. The
review informed compatibility behavior and regression tests; no review code or automated fixes were copied. No license
was declared in the review.

[CodeRabbit's full review of `be1b2f53`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6319799069)
identified lock expiry during synchronous scanning, alias and case-sensitive path round-trips, exact removal operands,
and missing fixture controls. The review informed behavior and tests; no review code or automated fixes were copied. No
license was declared in the review.

[CodeRabbit's review of `2c51207d`](https://github.com/zew1me/pi-buildout/pull/91#pullrequestreview-6320168099)
identified partial staging-file cleanup, cleanup-error masking, probed lock-ownership retention when the initial stamp
fails, under-lock repository key rechecks, subdirectory catalog-name scoping, colliding fixed aliases in
`skills active`, global alias removal instructions, and single-pass explicit-path normalization. The review informed
behavior and tests; no review code or automated fixes were copied. No license was declared in the review.

[`proper-lockfile` 4.1.2](https://github.com/moxystudio/node-proper-lockfile) (MIT, installed release) was consulted for
its `lockSync` filesystem adapter, mtime-based expiry and release behavior. The overlay keeps its public locking API,
checks the lease before atomic rename, and guards cleanup against an observed replacement; it does not copy the lock
implementation, heartbeat, or stale-lock recovery code.

On Windows, repository and directory scopes reject entries whose drive comes from the loading process (`D:review`,
`\review`). The exemption for Git Bash, MSYS, Cygwin, and WSL drive spellings (`/c/work`, `/mnt/c/work`,
`/cygdrive/c/work`) re-expresses the pattern matched by `normalizeWindowsShellPath` in Pi's MIT-licensed
`src/utils/paths.ts`, identical in every retained release (checked against the 1.0.3 through 1.6.0 baselines), so
spellings Pi converts to drive paths stay accepted. The full-string match was rechecked at Pi 1.10.0
(`23b38e60d3506a7fefc2b31db65e680f4d7a8350`) to exclude suffixes with line separators. Only the match condition was
adopted; the conversion itself is still performed by Pi's resolver and was not copied.

`pi-overlay/versions/<version>/replacements/dist/bundle/cli-runtime.js` and `rpc-entry.js` are original hand-written
wrappers, not derived from upstream's generated bundle output. They replace Pi's esbuild-produced bundled entrypoints so
the patched unbundled runtime handles CLI and RPC execution.

`scripts/skills-patch-103.test.mjs` pins the unchanged `dist/bundle/cli.js` loader with a byte-identical five-line
stand-in based on that MIT-licensed loader, and asserts it against each release's checksum manifest.

The overlay intentionally does not adopt Pi's automatic loading of every discovered skill, configured-path confinement,
new public resource-loader mutator APIs, or changes to Pi's unrelated extension, prompt, theme, package, trust, and
provider behavior.

This repository vendors no upstream source and maintains no fork. Upstream source is fetched per generation run against
pinned, checksum-verified inputs, and is not committed here.

## Downstream skills comparison

- Source: [nigel-upstart/pi-buildout](https://github.com/nigel-upstart/pi-buildout), MIT; reviewed downstream `main` at
  `5853d0a1834f3c361f9a3ccc8985e86a1ecb54c8`.
- `dc102aa22b5fb616b4e3b014e08b2fc67dc527e2` independently separates resolved remove paths from stored spellings in the
  fork's global/repository scopes. This cross-check confirmed the single-expansion behavior; this branch computes a
  comparison key from the original operand and retains its own directory-scope and empty-expansion rules.
- The downstream Git builder hardening and Pi 1.6.0 overlay were inspected for overlap. No downstream code, artifacts,
  fork-specific trust rules, release policy, or retained-version choices were imported in this comparison.

The session skill listing uses Pi's existing `file://` operand support in `packages/coding-agent/src/utils/paths.ts`
(verified across the pinned releases, including 1.6.0 at `faac585884ae2c013a6b1400f3e9e77f10b34bac`) so displayed paths
with spaces or literal variable syntax can be removed. Persisted add also retains an explicitly supplied `file://`
operand when it round-trips but the generated path would be misinterpreted. The overlay delegates resolution to Pi; its
Windows keyed-scope validation uses the same Node `fileURLToPath` decoder to inspect UNC paths before Pi resolves an
incomplete path against the process drive. It does not copy Pi's path resolver or add a new escape syntax. Only
`file://` is classified as a URL, matching Pi's decoder. The overlay also recognizes Pi's Windows-only `~\` home-path
convention before choosing a base for persisted entries; it leaves that spelling literal on POSIX. Across the retained
releases, Pi's resource loader and `loadSkills` resolve concrete paths with trimming enabled. The overlay rejects or
skips paths whose whitespace would be trimmed, rather than changing their path normalization. Pi's `resource-loader.ts`
also recomputes loader diagnostics when extensions supply skill paths. The integration tracks overlay activation
warnings separately until the next full reload, without changing Pi's skill discovery or diagnostic recomputation.

## Git checkout discovery

- Source: [Git](https://git-scm.com/), [canonical source repository](https://github.com/git/git), `v2.55.0`, GPL-2.0.
- The output of `git rev-parse --local-env-vars` identified repository-local environment variable names to exclude from
  the overlay's checkout discovery subprocess. Git's `setup.c` identifies the two C-locale non-repository diagnostics
  used to distinguish them from other `rev-parse` failures with the same status. The overlay matches those diagnostic
  strings but does not copy Git's repository discovery implementation. For repository keys, it uses Git's documented
  `rev-parse` options (`--show-toplevel` and `--absolute-git-dir`) to capture the worktree and metadata together. Git's
  [`builtin/rev-parse.c` at `v2.45.2`](https://github.com/git/git/blob/v2.45.2/builtin/rev-parse.c) shows that
  revision-filter flags such as `--max-count` are echoed in argument order. The overlay uses two differently tagged
  copies of the same paths to identify their boundary without interpreting a later discovery. It does not copy the
  parser, infer Git metadata locations, or rely on the absence of any particular text from a path. The same source at
  [`v2.20.0`](https://github.com/git/git/blob/v2.20.0/builtin/rev-parse.c) shows that bare repositories omit the root
  line; the overlay accepts this record shape without inventing a checkout root. When Git instead reports that a
  worktree is required, the overlay uses the documented `--is-inside-git-dir` and `--is-inside-work-tree` flags to
  confirm a rootless metadata context before pinning its Git directory for repository-scope writes.
- Git's documented `--git-dir` option lets remote lookup open the captured checkout's `.git` directly, including a
  linked worktree's gitfile. The overlay uses that CLI contract instead of a path-list ceiling. Git's
  [`builtin/remote.c` at `v2.55.0`](https://github.com/git/git/blob/v2.55.0/builtin/remote.c) supplies the C-locale
  `remote get-url` missing-remote diagnostic and exit status used to distinguish absence from a failed probe during
  repository-scope writes. [`v2.20.0`](https://github.com/git/git/blob/v2.20.0/builtin/remote.c) uses a different exact
  diagnostic and status for the same outcome; both forms are recognized. Git's
  [`trace.c` at `v2.55.0`](https://github.com/git/git/blob/v2.55.0/trace.c) identifies the legacy `GIT_TRACE` prefix;
  only the pinned remote probe ignores that prefix before an exact missing-remote diagnostic. No Git implementation code
  was copied.

## Pi documentation and examples

- Source: `@earendil-works/pi-coding-agent`
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Releases reviewed: `0.80.6`, `0.82.0`, `0.82.1`, `0.83.0`, `0.84.0`, `0.84.1`, `0.84.2`, `0.84.4`, `0.85.1`, `0.99.2`,
  and `1.0.3`
- Latest documentation and example revision reviewed: `d78dc83d633229d12f8b79631384c4c2717c399f`
- License declared by the package: MIT

Ideas and API patterns used:

- Extension tool registration, lifecycle shutdown hooks, resource discovery, and TUI tool rendering.
- The versioned skills catalog reuses `DefaultPackageManager.resolve()` and its resolved-resource metadata to discover
  package and settings skills with upstream manifest, filtering, scope, and precedence behavior. The catalog merge and
  opt-in activation logic remain original code; Pi's automatic skill loading is intentionally not adopted.
- The skills patches adapt the synchronous `proper-lockfile` acquisition/retry and `finally` release pattern from Pi's
  trust manager so skill configuration updates serialize across processes.
- SDK `AgentSession.compact()` with custom instructions and in-memory sessions.
- RPC JSONL framing and the `prompt`, `steer`, `follow_up`, `abort`, state, and event protocols. The real-RPC
  integration test exercises these documented patterns against the pinned Pi CLI with a test-only provider registered
  through `ExtensionAPI.registerProvider` and a deterministic loopback streaming endpoint; no Pi provider or RPC client
  code was copied.
- Model-registry authentication, fuzzy CLI-equivalent model resolution, thinking-level capability maps, and normal child
  resource inheritance.
- Pi's thinking-level clamp policy (prefer the nearest supported level above the request, fall back downward only when
  necessary) is a conceptual adaptation, reimplemented in `extensions/subagents/helpers.ts`; no Pi code was copied.
  `supportedThinkingLevels` additionally narrows OpenAI's direct GPT-5.6 levels beyond what Pi's generated model
  metadata declares, because the live endpoint rejects `minimal` and `max`. Pi's own permissive handling of those two
  levels is intentionally not adopted.
- Pi's bundled subagent and custom-compaction examples as reference implementations for process invocation, output
  bounds, and compaction setup.

Major pieces intentionally not adopted include Pi's full interactive mode, session-replacement runtime, prompt-template
workflows, production custom provider implementations, and bundled role-based subagent profiles. No Pi source file or
example was copied verbatim; the extension is original code using Pi's published APIs and adapting the documented
architectural patterns.

Pi's official launcher signatures and managed marker fields informed nonexecuting managed-install recognition:
<https://github.com/earendil-works/pi>, local source revision `741fb3a686f8dcc075f12ea77f985967ced59e21`
(`packages/coding-agent/src/package-manager-cli.ts`; MIT), plus the installed official launcher. These are behavioral
references only; no launcher code, execution, installation, or self-update machinery was copied or adopted.
