# Attribution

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

## Pi 1.0.3 `/skills` runtime patch (retired)

- Source: `@earendil-works/pi-coding-agent@1.0.3`
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `d78dc83d633229d12f8b79631384c4c2717c399f` (`v1.0.3`), from npm `gitHead`
- Source archive: `pi-1.0.3-source.tar.gz`, verified against the release's published `SHA256SUMS`
- License declared by the package: MIT

[`pi-overlay/versions/1.0.3/integration.patch`][retired-1.0.3-integration] adapts the existing opt-in skills seam to the
MIT-licensed 1.0.3 TypeScript sources and documentation. The generated `skills.patch` modifies the published resource
loader, slash-command list, CLI and interactive entry points, and `docs/skills.md`; it adds this repository's original
skill-management modules. The patch reuses Pi's package/resource discovery, project-trust, and `proper-lockfile` APIs,
including the adapted lock pattern described under the TypeScript overlay below. It keeps discovered skills
catalog-only, enables explicit global, repository, and session activation, preserves explicit `--skill` paths when
`--no-skills` is used, and leaves Pi's unrelated extensions, prompts, themes, packages, providers, trust behavior, and
bundled chunks unchanged. It does not copy Pi's automatic skill-loading behavior or its runtime implementation into the
overlay.

The `cli-runtime.js` and `rpc-entry.js` replacements are original wrappers written for this repository, not derived from
upstream's bundle output; Pi's published `dist/bundle/cli.js` compile-cache loader remains unchanged and is pinned by
checksum. Source inputs are fetched from the 1.0.3 release archive and npm tarball with committed checksums; no complete
Pi source checkout is committed.

## Pi 1.0.4 `/skills` runtime patch (retired)

- Source: `@earendil-works/pi-coding-agent@1.0.4`
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `7c10bd4337495ee613f2224843ecdf349b80d1df` (`v1.0.4`), from npm `gitHead`
- Source archive: `pi-1.0.4-source.tar.gz`, verified against the release's published `SHA256SUMS`
- License declared by the package: MIT

The retired 1.0.4 integration patch adapted the opt-in skills seam to the MIT-licensed TypeScript sources and
documentation. Its generated patch modified Pi's published resource loader, slash-command list, CLI and interactive
entry points, and skill documentation. It adds this repository's original skill-management modules and reuses Pi's
package/resource discovery, project-trust, and `proper-lockfile` APIs. It preserves explicit `--skill` with
`--no-skills`, makes discovered skills catalog-only until activated, and leaves unrelated extensions, prompts, themes,
packages, providers, trust behavior, and bundled chunks unchanged. Pi's automatic loading of all discovered skills and
its skill implementation were not copied into the overlay. The original `cli-runtime.js` and `rpc-entry.js` wrappers are
reused from the earlier patch; the published `dist/bundle/cli.js` loader is unchanged and checksum-pinned. Inputs come
from the verified release archive and npm tarball; no complete Pi source checkout is committed.

## Pi 1.1.0 `/skills` runtime patch (retired)

- Source: `@earendil-works/pi-coding-agent@1.1.0`
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `abe508e1b89912adde45528136c3221eb69acdd7` (`v1.1.0`)
- Source archive: `pi-1.1.0-source.tar.gz`, verified against the release's published `SHA256SUMS`
- License declared by the package: MIT

[`pi-overlay/versions/1.1.0/integration.patch`][retired-1.1.0-integration] adapts the opt-in skills seam to Pi 1.1.0's
MIT-licensed TypeScript sources and documentation. The generated `skills.patch` modifies the published resource loader,
slash-command list, CLI and interactive entry points, and skill documentation. It adds this repository's original
skill-management modules and reuses Pi's package/resource discovery, project-trust, and `proper-lockfile` APIs. It keeps
catalog skills inactive until explicitly enabled, preserves explicit `--skill` paths with `--no-skills`, and does not
copy Pi's automatic skill loading or its skill implementation. The original `cli-runtime.js` wrapper reuses Pi's
`setupCli()` path; the original `rpc-entry.js` wrapper also preserves Pi 1.1.0's process markers and HTTP-dispatcher
setup. The published `dist/bundle/cli.js` loader remains unchanged and checksum-pinned. No complete Pi source checkout
is committed.

## Pi 1.3.0 `/skills` runtime patch (retired)

- Source: `@earendil-works/pi-coding-agent@1.3.0`
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `71023aec1546d6d677a65669c5665c0927ce0dd0` (`v1.3.0`), the commit the lightweight release
  tag points to; the npm registry publishes no `gitHead` for this release, and the commit is unsigned
- Source archive: `pi-1.3.0-source.tar.gz`, verified against the release's published `SHA256SUMS`
- npm tarball: `pi-coding-agent-1.3.0.tgz`, pinned by SHA-256 and registry integrity
- License declared by the package: MIT

[`pi-overlay/versions/1.3.0/integration.patch`][retired-1.3.0-integration] is the 1.1.0 seam rebased onto Pi 1.3.0's
MIT-licensed TypeScript sources and documentation: the added and removed lines are unchanged, and only hunk positions
and blob indexes differ. The generated `skills.patch` modifies the published resource loader, slash-command list, CLI
and interactive entry points, and skill documentation, within the same 48-line seam budget. It adds this repository's
original skill-management modules, which compile byte-identically to the 1.1.0 output, and reuses Pi's package/resource
discovery, project-trust, and `proper-lockfile` APIs. It keeps catalog skills inactive until explicitly enabled,
preserves explicit `--skill` paths with `--no-skills`, and does not copy Pi's automatic skill loading or its skill
implementation. The original `cli-runtime.js` and `rpc-entry.js` wrappers are reused byte-for-byte from 1.1.0 because Pi
1.3.0's `src/cli.ts`, `src/rpc-entry.ts`, and `src/cli/setup.ts` are unchanged. The published `dist/bundle/cli.js`
loader remains unchanged and checksum-pinned. Upstream changes elsewhere in 1.3.0, including those near the seams, were
not adopted. No complete Pi source checkout is committed.

## Pi 1.6.0 `/skills` runtime patch

- Source: `@earendil-works/pi-coding-agent@1.6.0` (MIT)
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `faac585884ae2c013a6b1400f3e9e77f10b34bac` (`v1.6.0`)

The [1.6.0 integration patch](pi-overlay/versions/1.6.0/integration.patch) adapts the existing seam to Pi's 1.6.0
TypeScript sources and skill documentation, including the changed model-resolver import context in `main.ts`. It reuses
this repository's shared skill management (including directory scope) and CLI/RPC wrappers. The generated patch contains
edits to upstream runtime files and docs; it does not vendor the upstream tree, adopt Pi's auto-loading policy, or
rebuild its bundled chunks.

## Pi 1.5.2 `/skills` runtime patch (retired)

- Source: [nigel-upstart/pi-buildout](https://github.com/nigel-upstart/pi-buildout), commit
  `0704169310246b2b4fe8144f94ad4314c4a382e3`, MIT.
- Upstream Pi: [earendil-works/pi](https://github.com/earendil-works/pi), release `v1.5.2`, commit
  `b4afdddf44e059c67ccf5097e5317d913521b470`, MIT.

The 1.5.2 integration seam, entrypoint wrappers, and pinned build inputs are adapted from the downstream patch, which
modifies Pi source and documentation. The generated runtime patch uses this repository's shared overlay and portable
path behavior rather than copying downstream's generated skill implementation. Other downstream changes and a complete
Pi source checkout were not adopted.

## Pi 1.4.0 `/skills` runtime patch (retired)

- Source: `@earendil-works/pi-coding-agent@1.4.0`
- Canonical repository: <https://github.com/earendil-works/pi> (`packages/coding-agent`)
- Upstream revision reviewed: `4a080252f06caf63a525d7873c5d94d3c23887e0` (`v1.4.0`), the commit referenced by the
  lightweight release tag; the npm registry publishes no `gitHead`, and GitHub reports the commit as unsigned
- Source archive: `pi-1.4.0-source.tar.gz`, verified against the release's published `SHA256SUMS`
- npm tarball: `pi-coding-agent-1.4.0.tgz`, pinned by SHA-256 and registry integrity
- License declared by the package: MIT

[`pi-overlay/versions/1.4.0/integration.patch`][retired-1.4.0-integration] adapts the existing seam against Pi 1.4.0's
MIT-licensed TypeScript sources and documentation. The modified-code patch retains the same additions and removals as
1.3.0; the interactive-mode hunk positions and blob indexes are refreshed. The generated `skills.patch` changes the
resource loader, slash-command list, CLI/interactive dispatch, and skill documentation within the same 48-line
generated-runtime seam budget. It adds this repository's original skill-management modules unchanged, reusing Pi's
package discovery, project trust, path, and locking APIs rather than copying its skill implementation. The original
CLI/RPC wrappers are reused byte-for-byte from 1.3.0 after reviewing 1.4.0's unchanged entrypoint sources and setup. The
unchanged compile-cache loader is checksum-pinned. The build order follows 1.4.0's root build, with telemetry first.
Pi's automatic activation of all discovered skills and unrelated runtime changes are intentionally not adopted into the
overlay; unrelated package files and bundled chunks are left unchanged. No complete Pi source checkout is committed.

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
`patches/pi-<version>/` are generated from it. Patches for Pi releases before 1.6.0, the minimum supported release, are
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
and `docs/skills.md`. Its unchanged context and modified lines derive from the MIT-licensed Pi package. Directory scope
is original overlay logic; it reuses Pi's existing path order and `loadSkills` behavior (first name wins and symlink
aliases of an already-loaded skill are skipped). In the retained releases, Pi's `src/main.ts` passes `--skill` as
`additionalSkillPaths`; the overlay preserves upstream's placement of those paths after the primary list. It does not
adopt a new collision policy or copy the loader implementation. Pi 1.6.0 (`faac585884ae2c013a6b1400f3e9e77f10b34bac`,
MIT) also confirms the boundary used for session activation: `additionalSkillPaths` accepts already resolved paths, and
ordinary resource paths use Pi's existing `resolvePath`. The overlay passes the validated path without adding another
expansion step or copying the upstream resolver. Pi 1.6.0's `src/core/skills.ts` checks `.md` on the supplied path for
individual files, even after following a symlink for `stat`. The overlay keeps that spelling when a canonical spelling
would lose the suffix, and prevents an unusable persisted spelling from shadowing it in Pi's canonical path merge. It
does not copy the skill-loading or path-merge code.

On Windows, repository and directory scopes reject entries whose drive comes from the loading process (`D:review`,
`\review`). The exemption for Git Bash, MSYS, Cygwin, and WSL drive spellings (`/c/work`, `/mnt/c/work`,
`/cygdrive/c/work`) re-expresses the pattern matched by `normalizeWindowsShellPath` in Pi's MIT-licensed
`src/utils/paths.ts`, identical in every retained release (checked against the 1.0.3 through 1.6.0 baselines), so
spellings Pi converts to drive paths stay accepted. Only the match condition was adopted; the conversion itself is still
performed by Pi's resolver and was not copied.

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
  line; the overlay accepts this record shape without inventing a checkout root.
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

[retired-1.0.3-integration]:
  https://github.com/zew1me/pi-buildout/blob/8250d571f6346e6ee2788ea0ffd2c1a452d30cd1/pi-overlay/versions/1.0.3/integration.patch
[retired-1.1.0-integration]:
  https://github.com/zew1me/pi-buildout/blob/8250d571f6346e6ee2788ea0ffd2c1a452d30cd1/pi-overlay/versions/1.1.0/integration.patch
[retired-1.3.0-integration]:
  https://github.com/zew1me/pi-buildout/blob/8250d571f6346e6ee2788ea0ffd2c1a452d30cd1/pi-overlay/versions/1.3.0/integration.patch
[retired-1.4.0-integration]:
  https://github.com/zew1me/pi-buildout/blob/8250d571f6346e6ee2788ea0ffd2c1a452d30cd1/pi-overlay/versions/1.4.0/integration.patch
