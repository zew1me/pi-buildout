# Pi `/skills` TypeScript overlay

The authored form of the `/skills` runtime patch. Reviewed TypeScript here is the source of truth; the artifacts under
`patches/pi-<version>/` are generated from it.

Pi releases before 1.0.3 are unsupported. The latest patched release, up to four previous releases, and the 1.0.3 test
baseline keep a `versions/<version>/` directory here (see the root README). Retiring a version removes that directory
and its `patches/pi-<version>/` artifacts in the same change.

Repository and directory scopes require Git 2.20 or newer; older Git is unsupported. Checkout discovery uses
`git rev-parse --absolute-git-dir` (added in Git 2.13) and relies on Git 2.20's bare-repository and missing-remote
output.

## Layout

| Path                                   | What it is                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skill-management-core.ts`             | All original logic, including the interactive `/skills` command body. Imports nothing — Node built-ins and Pi's own helpers arrive through the injected `SkillEnvironment` seam. |
| `skill-management.ts`                  | The Pi-facing shell. The only file that names Pi modules; it binds the real implementations and keeps each export's signature identical to what Pi's call sites use.             |
| `skill-management-core.test.mjs`       | Focused unit tests over the core, using a fake environment. No real filesystem, no real git.                                                                                     |
| `versions/<version>/integration.patch` | The seam edits against upstream `packages/coding-agent` TypeScript source.                                                                                                       |
| `versions/<version>/replacements/`     | Files copied verbatim over the published package, not built from source.                                                                                                         |

## Why the core/shell split

Pi's source imports its own modules with `.ts` specifiers (`../config.ts`), enforced upstream by
`npm run check:ts-relative-imports`. Those specifiers resolve only inside a Pi source tree. Keeping every upstream
reference in one thin shell means:

- `skill-management-core.ts` type-checks and unit-tests inside this repository with no stubs and no loader tricks, under
  the repo's normal `strictTypeChecked` ESLint and `tsc --noEmit` gates;
- `skill-management.ts` is type-checked where it actually lives, by upstream's own `tsgo` against real upstream types,
  during patch generation. It is excluded from this repo's `tsconfig.json` and ESLint config because its imports cannot
  resolve here.

Hand-written `.d.ts` stubs were considered and rejected: they drift from upstream and prove less than compiling against
the real thing.

Keep the shell as thin as it can be. Because it is outside this repository's ESLint and `tsc` runs, anything that lives
there is checked only by upstream's compiler — no strict lint rules, no complexity limit. Logic put there and later
moved into the core has arrived carrying lint errors more than once. New logic belongs in `skill-management-core.ts`;
the shell should only bind and forward.

## Minimal seam policy

Keep behavior in `skill-management*.ts` where possible. The resource loader keeps activation warnings separate from its
own diagnostics so extending its skill paths cannot clear them before the next reload.

Measured against each clean package, edits to pre-existing upstream files:

| Pre-existing upstream file                   | All retained versions |
| -------------------------------------------- | --------------------- |
| `dist/core/resource-loader.js`               | 19                    |
| `dist/core/slash-commands.js`                | 1                     |
| `dist/main.js`                               | 5                     |
| `dist/modes/interactive/interactive-mode.js` | 26                    |
| **Total**                                    | **51**                |

The seams make the same calls across these releases. Each one extends the existing `getCwdRelativePath` import from
`utils/paths.ts` with `resolvePath` in `interactive-mode.ts`, rather than adding a second import from the same module.
The shared `skill-management*.ts` needed no change for these releases and compiles to byte-identical
`dist/core/skill-management*.js` across the retained versions. Pi 1.6.0 has its own integration patch because upstream
changed the model-resolver import next to the CLI seam.

The budget counts only files where upstream code is edited in place. Files the patch _adds_ are ours; `docs/skills.md`
and the two bundled entrypoints are replaced wholesale rather than surgically edited, so none of them belong in a number
meant to track how much upstream code we reach into. The generation pipeline enforces the total as
`maxUpstreamEditedLines` in `versions/<version>/upstream.json`, so the policy is a build failure rather than a review
convention.

Two consequences worth knowing:

- `DefaultResourceLoader` no longer gains any skill-specific API. The five methods the earlier patch added to it —
  `getActiveSkillPaths`, `invalidateSkillCatalogCache`, `normalizeSkillEntry`, `resolveSkillEntry`,
  `findCatalogSkillPath` — are free functions here. Interactive session scope resolves entries through this module too,
  rather than reaching into the loader.
- The catalog cache is now local to `resolveActiveSkillPaths`. It was only ever reachable from one call path (`reload()`
  → `getActiveSkillPaths()` → `resolveSkillEntry()`), so an instance field and its invalidation were never reused across
  calls. Behaviour is unchanged; the end-to-end catalog test is the check on that.

## Delivery: why a patch rather than copying files in

The installer already delivers `dist/core/skill-management.js` as a _new_ file, through a `--- /dev/null` hunk tracked
by `baseline.absent` and `patched.sha256`. A file added through the patch **is** a copied-in file — it simply travels
through a channel that already has checksum verification, atomic replacement with rollback, refusal on unknown or mixed
state, and upgrade migrations. A second copy mechanism would duplicate that machinery and lose the verification.

Repository-relative activations follow a repository's remote identity across clones and worktrees, but loading them
requires trust in the current checkout. Trust is not inherited from the checkout that enabled the skill. An untrusted
checkout leaves the entry in place and reports why it was skipped. The `pre-checkout-trust` migrations recognize the
shipped state before that trust change. The `pre-directory-scope` migrations recognize the shipped trust-aware patch at
`21c1c9c` before directory scope, for each retained Pi version.

Registering `/skills` from a Pi **extension** was evaluated and rejected. The extension API does offer
`registerCommand()` and `ctx.reload()`, but `ExtensionContext` exposes no resource loader, no `getSkills`, and no
`additionalSkillPaths`. An extension therefore cannot implement session scope, cannot make skills opt-in at all — which
is the whole point of the `resource-loader` change — and cannot serve non-interactive `pi skills …`. Worth revisiting if
Pi ever exposes the resource loader to extensions.

## Source acquisition

Per version, `versions/<version>/upstream.json` pins the inputs. Two properties make this reproducible:

- **The exact upstream commit is published.** Each pinned revision matches `ATTRIBUTION.md` exactly. For 1.0.3 and
  1.0.4, it is the npm registry's `gitHead` (`1.0.3` → `d78dc83d633229d12f8b79631384c4c2717c399f`, `1.0.4` →
  `7c10bd4337495ee613f2224843ecdf349b80d1df`). The registry publishes no `gitHead` for 1.1.0, 1.3.0, or 1.4.0, so their
  revisions are the commits the release tags point to (`1.1.0` → `abe508e1b89912adde45528136c3221eb69acdd7`, `1.3.0` →
  `71023aec1546d6d677a65669c5665c0927ce0dd0`, `1.4.0` → `4a080252f06caf63a525d7873c5d94d3c23887e0`). Pi 1.5.2 pins
  release revision `b4afdddf44e059c67ccf5097e5317d913521b470`; 1.6.0 pins release revision
  `faac585884ae2c013a6b1400f3e9e77f10b34bac`.
- **Upstream ships a deterministic source archive.** Each GitHub release carries `pi-<version>-source.tar.gz` (built by
  upstream's `scripts/create-source-archive.sh`) alongside a `SHA256SUMS`. GitHub's _auto-generated_ tag tarballs are
  not byte-stable and are deliberately not used.

A git submodule was rejected: it vendors the whole tree for no reproducibility gain. A long-lived fork was rejected as
unjustified unless we intend to contribute to or maintain an upstream branch. Upstream is MIT; this repository vendors
no upstream source.

## Reproducibility

Building the pinned source archive reproduces the published npm runtime **exactly**: for each retained version, the
clean build reproduces all four pre-existing runtime files tracked by each patch byte-for-byte before the overlay is
applied. No normalization is applied. If that ever stops holding, generation fails rather than emitting a patch carrying
toolchain noise.

Two caveats the pipeline must respect:

- `dist/bundle/` is esbuild output with content-hashed chunks and is never rebuilt. The patch replaces the bundled
  entrypoints with the small wrappers in `replacements/`, so only their baseline hashes are needed and those come from
  the npm tarball. `dist/bundle/cli.js` is a loader that enables Node's compile cache and `require()`s
  `dist/bundle/cli-runtime.js`, so the patch replaces `cli-runtime.js` and `rpc-entry.js` and keeps the loader, declared
  `"source": "unchanged"` so both checksum manifests pin it and the installer rejects a package whose loader would
  bypass the replaced runtime. Pi 1.0.3, 1.0.4, 1.1.0, 1.3.0, and 1.4.0 share this loader contract. The Pi 1.1.0, 1.3.0,
  and 1.4.0 RPC wrapper additionally preserves upstream's process markers and HTTP-dispatcher setup; 1.3.0 and 1.4.0
  reuse the 1.1.0 wrappers byte-for-byte because upstream's entrypoint sources and loader are unchanged.
- The pipeline builds each release's workspace chain explicitly and gates on the artifact comparison, never on the root
  build's exit status. A workspace can report a type error while still emitting output the comparison accepts, so the
  exit status alone is not evidence. `workspaceBuildOrder` follows each release's root `build` script: 1.0.3 includes
  `packages/codemode`, `packages/mcp`, and `packages/durable`, 1.0.4 adds `packages/env` before `packages/agent`, 1.1.0
  retains that order, and 1.3.0 keeps it but drops `packages/protocol`, `packages/client`, and `packages/server`, which
  its source archive no longer contains. Pi 1.4.0 keeps that package set but moves `packages/telemetry` first, as
  upstream's root build now does. Pi 1.5.2 and 1.6.0 also build `packages/schema` before `packages/chord`.

All retained releases build with the released `typescript` `7.0.2` (`tsc`). If a pinned compiler is withdrawn or its
emit changes, reproducibility breaks; the scheduled drift job is the detector.

The Pi 1.6.0 drift job also applies the patch to an isolated npm install. It checks dispatch wiring in the resulting
files, runs `pi skills list` through the published CLI loader, and sends an RPC `get_commands` request to verify that
only enabled skills are exposed. Missing fixture files or baseline manifests fail the smoke tests rather than skipping
them.
