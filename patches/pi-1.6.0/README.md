# Pi 1.6.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.6.0`. It uses the shared
[TypeScript overlay](../../pi-overlay) and a [version-specific integration patch](../../pi-overlay/versions/1.6.0/integration.patch).
This is the minimum supported Pi release.

The [upstream manifest](../../pi-overlay/versions/1.6.0/upstream.json) pins the source release and npm package.
The builder compares the unmodified source build with the published runtime, enforces the 48-line integration budget,
and verifies the patched files against `patched.sha256`. The installer checks `baseline.sha256` and `baseline.absent`
before applying the patch. Do not apply it to another Pi version.

The shared overlay now also carries the saved-path handling introduced with the Pi 1.9 patches. A resolved path that
contains a `$NAME` or `${NAME}` sequence is saved as `{ "source": ..., "literal": true }`, so it is never expanded,
and empty or invalid saved paths are reported as warnings instead of stopping the reload. The 1.9-only trust guards
are inert here, because Pi 1.6.0 never saves project trust implicitly.

The installer upgrades three earlier patched states in place: `pre-literal-paths` (the patch shipped before that
change), `pre-checkout-trust`, and `pre-error-cause`. The catalog test reconstructs each state and runs the installer
against it.

```bash
npm run patches:build -- --version 1.6.0
npm run patches:check -- --version 1.6.0
```

To test against a clean Pi 1.6.0 installation without modifying it:

```bash
PI_SKILLS_TEST_VERSION=1.6.0 PI_SKILLS_TEST_PACKAGE_DIR=/path/to/clean/pi-package \
  node --test scripts/skills-catalog.test.mjs
```
