# Pi 1.10.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.10.0`. Its
[integration patch](../../pi-overlay/versions/1.10.0/integration.patch) is the
[Pi 1.9.1 integration](../../pi-overlay/versions/1.9.1/integration.patch) rebased onto 1.10.0, with identical added and
removed lines. Only the hunk offsets in `resource-loader.ts` and `interactive-mode.ts` move, because upstream changed
context-file deduplication and disabled the Radius intro. See the [Pi 1.9.0 patch guide](../pi-1.9.0/README.md) for
what the integration changes.

The [upstream manifest](../../pi-overlay/versions/1.10.0/upstream.json) pins the 1.10.0 source archive and npm tarball.

```bash
node scripts/build-pi-patch.mjs --version 1.10.0
node scripts/build-pi-patch.mjs --version 1.10.0 --check
```

To test against a clean Pi 1.10.0 installation without modifying it:

```bash
PI_SKILLS_TEST_VERSION=1.10.0 PI_SKILLS_TEST_PACKAGE_DIR=/path/to/clean/pi-package \
  node --test scripts/skills-catalog.test.mjs scripts/skills-patch-dispatch.test.mjs
```

The `pre-directory-scope` migration upgrades the preceding patch for this version in place.
