# Pi 1.9.1 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.9.1`. Its
[integration patch](../../pi-overlay/versions/1.9.1/integration.patch) is the
[Pi 1.9.0 integration](../../pi-overlay/versions/1.9.0/integration.patch) rebased onto 1.9.1's shifted
`interactive-mode.ts`; behavior is identical. See the [Pi 1.9.0 patch guide](../pi-1.9.0/README.md) for what the
integration changes. Like 1.9.0, the installer upgrades the previously shipped `pre-anchored-paths` state in place.

The [upstream manifest](../../pi-overlay/versions/1.9.1/upstream.json) pins the 1.9.1 source archive and npm tarball.

```bash
node scripts/build-pi-patch.mjs --version 1.9.1
node scripts/build-pi-patch.mjs --version 1.9.1 --check
```

To test against a clean Pi 1.9.1 installation without modifying it:

```bash
PI_SKILLS_TEST_VERSION=1.9.1 PI_SKILLS_TEST_PACKAGE_DIR=/path/to/clean/pi-package \
  node --test scripts/skills-catalog.test.mjs scripts/skills-patch-dispatch.test.mjs
```

The `pre-directory-scope` migration upgrades the preceding patch for this version in place.
