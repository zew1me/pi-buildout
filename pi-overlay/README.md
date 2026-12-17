# Pi `/skills` TypeScript overlay

The authored form of the `/skills` runtime patch. Reviewed TypeScript here is the source of truth; the artifacts under
`patches/pi-<version>/` are generated from it.

Pi releases before 1.9.0 are unsupported. The latest patched release and up to four previous releases at or above that
floor keep a `versions/<version>/` directory here (see the root README). Retiring a version removes that directory and
its `patches/pi-<version>/` artifacts in the same change.

Repository and directory scopes require Git 2.20 or newer; older Git is unsupported. Checkout discovery uses
`git rev-parse --absolute-git-dir` (added in Git 2.13) and relies on Git 2.20's bare-repository and missing-remote
output.

Adding an eligible catalog skill by name with `--directory` inside a checkout saves the selected file rather than
looking up the name again at reload. Checkout-root catalog pins still require project trust. User catalog pins save a
literal absolute file path and keep the name as the removal operand. Reload skips a pin if its saved path is no longer a
Markdown file, without falling back to a same-named skill. Existing bare-name entries are unchanged, and
`/skills active` lists them only by their stored name. Before removing one, note the file it selects: start
`pi --verbose` from the same working directory, and the expanded `[Skills]` startup section lists each loaded skill's
file path. Then re-add the name from the checkout root—or re-add that explicit path if the skill lives under a checkout
subdirectory—to pin the intended file. The two differ in trust: an explicit directory path loads without project trust,
while a checkout-root name pin still requires it, so prefer the name pin for a skill at the checkout root.

Ordinary `remove` operands still resolve relative to the current working directory. If two activations cannot be
selected safely by path, or a directory entry contains expanding variables, `active` prints an exact stored-entry
removal command. For example, `/skills remove --repo --stored-literal -- ./$TAG/review` selects only the literal record.
Use `--stored-expanding` to select the same saved spelling as an expanding record, or `--stored-catalog` (or
`--stored-catalog=<name>` when a catalog name is recorded) in directory scope to select a pinned checkout catalog
record. These selectors are only for persisted scopes and do not resolve or expand the operand. The CLI lists separate
POSIX shell and PowerShell forms to keep the saved spelling intact.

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

| Pre-existing upstream file                   | 1.9.0, 1.9.1, 1.10.0 |
| -------------------------------------------- | -------------------- |
| `dist/core/project-trust.js`                 | 2                    |
| `dist/core/resource-loader.js`               | 19                   |
| `dist/core/slash-commands.js`                | 1                    |
| `dist/main.js`                               | 16                   |
| `dist/modes/interactive/interactive-mode.js` | 37                   |
| **Total**                                    | **75**               |

Every retained version builds the same shared `skill-management*.ts`, so `dist/core/skill-management*.js` are
byte-identical across them; integration patches touch only upstream files.

Repository-relative skills follow Pi's normal project trust, and the patch changes no other trust behavior. Because a
checkout-relative activation loads files from the checkout, the seams count it wherever upstream counts trust-requiring
project resources: `main.ts` and `project-trust.ts` include it when deciding whether to ask for trust at startup and
whether a session started without project resources, and `interactive-mode.ts` includes it when a reload saves such a
session's implicit trust. Under `--no-skills` the activation does not count at startup and never loads, and its presence
blocks an implicit trust write on reload because that decision would also authorize the suppressed activation. The
loader activates the entry whenever the project is trusted, however that trust was reached, so SDK hosts keep upstream's
trust semantics. `main.ts` also gives each runtime its own copy of the CLI `--skill` list, so a session-scope change
never alters the list a later `/new` starts from, and the interactive `/skills` handler is bound to the session that
issued it. The logic behind those calls lives in the shared core. Pi 1.9.1's integration patch differs from 1.9.0's only
in `interactive-mode.ts` hunk offsets, and Pi 1.10.0's differs from 1.9.1's only in `resource-loader.ts` and
`interactive-mode.ts` hunk offsets. "Pi 1.9 seams" below covers all three.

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
checkout leaves the entry in place and reports why it was skipped. Pi 1.9.0 and 1.9.1 upgrade migrations recognize
`pre-anchored-paths`, the patch shipped before repository paths were stored with a leading `./`, explicit paths had to
contain a skill, and session removal by name learned to split a directory activation. Each retained version also
recognizes the `pre-directory-scope` state it shipped immediately before this change.

Registering `/skills` from a Pi **extension** was evaluated and rejected. The extension API does offer
`registerCommand()` and `ctx.reload()`, but `ExtensionContext` exposes no resource loader, no `getSkills`, and no
`additionalSkillPaths`. An extension therefore cannot implement session scope, cannot make skills opt-in at all — which
is the whole point of the `resource-loader` change — and cannot serve non-interactive `pi skills …`. Worth revisiting if
Pi ever exposes the resource loader to extensions.

## Source acquisition

Per version, `versions/<version>/upstream.json` pins the inputs. Two properties make this reproducible:

- **The exact upstream commit is published.** Each pinned revision matches `ATTRIBUTION.md` exactly. Pi 1.9.0 pins
  `1a6ac0bd5f435e21e35f1f9314ac24765664820d`, Pi 1.9.1 pins `85d8aa1104042064da11f68c1f77cbd931dbb769`, and Pi 1.10.0
  pins `23b38e60d3506a7fefc2b31db65e680f4d7a8350`.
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
  bypass the replaced runtime. The RPC wrapper also preserves upstream's process markers and HTTP-dispatcher setup.
- The pipeline builds each release's workspace chain explicitly and gates on the artifact comparison, never on the root
  build's exit status. A workspace can report a type error while still emitting output the comparison accepts, so the
  exit status alone is not evidence. `workspaceBuildOrder` follows each release's root `build` script; Pi 1.9.0, 1.9.1,
  and 1.10.0 build `packages/telemetry` first and `packages/schema` before `packages/chord`.

All retained releases build with the released `typescript` `7.0.2` (`tsc`). If a pinned compiler is withdrawn or its
emit changes, reproducibility breaks; the scheduled drift job is the detector.

For each retained version, the drift job also applies the patch to an isolated npm install. It checks dispatch wiring in
the resulting files, runs `pi skills list` through the published CLI loader, and sends an RPC `get_commands` request to
verify that only enabled skills are exposed. Missing fixture files or baseline manifests fail the smoke tests rather
than skipping them.
