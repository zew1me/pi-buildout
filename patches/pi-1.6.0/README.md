# Pi 1.6.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.6.0`. It uses the shared
[TypeScript overlay](../../pi-overlay) and a [version-specific integration patch](../../pi-overlay/versions/1.6.0/integration.patch).
This is the minimum supported Pi release.

The [upstream manifest](../../pi-overlay/versions/1.6.0/upstream.json) pins the source release and npm package.
The builder compares the unmodified source build with the published runtime, enforces the 51-line integration budget,
and verifies the patched files against `patched.sha256`. The installer checks `baseline.sha256` and `baseline.absent`
before applying the patch to a clean package. It can migrate the original 1.6.0 patch at `18417b6` using
`pre-checkout-trust`, the trust-aware patch at `21c1c9c` using `pre-error-cause`, the patch at `030acda` using
`pre-literal-paths`, or the last patch before directory scope using `pre-directory-scope`. Do not apply these artifacts to another Pi version.

The shared overlay now also carries the saved-path handling introduced with the Pi 1.9 patches. When an added path
resolves to a spelling that contains a `$NAME` or `${NAME}` sequence, it is saved as
`{ "source": ..., "literal": true }`: those sequences are kept as literal text rather than substituted, although a
leading `~` is still expanded on load. A `~` or `$NAME` spelling that resolves when it is added is saved as typed,
without `literal`, and its variables are expanded each time skills load. Empty or invalid saved paths, and skill
configuration that exists but cannot be read, are reported as warnings instead of stopping the reload.

Pi 1.6.0 itself saves project trust implicitly: when a session starts with no trust-requiring project resources, a
later reload that finds some can persist trust for the checkout. The Pi 1.9 integration guards that save against
repository-relative skill activations, but the 1.6.0 integration does not wire the guard
(`hasRepositoryRelativeSkills`) or the implicit-trust input (`projectTrustIsImplicit`), so on 1.6.0 a reload can
still save trust that later activates a checkout-relative repository entry. Review repository-relative activations
before reloading in a checkout you have not explicitly trusted.

The catalog test reconstructs each supported upgrade state and runs the installer against it.

```bash
npm run patches:build -- --version 1.6.0
npm run patches:check -- --version 1.6.0
```

To test against a clean Pi 1.6.0 installation without modifying it:

```bash
PI_SKILLS_TEST_VERSION=1.6.0 PI_SKILLS_TEST_PACKAGE_DIR=/path/to/clean/pi-package \
  node --test scripts/skills-catalog.test.mjs
```
