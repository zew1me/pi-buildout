# Pi 1.9.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.9.0`, the minimum supported release. It
uses the shared [TypeScript overlay](../../pi-overlay), the shared CLI/RPC wrappers, and a
[version-specific integration patch](../../pi-overlay/versions/1.9.0/integration.patch).

Trusted project `.agents/skills/` directories appear in the catalog but stay inactive until enabled. A configured
checkout-relative repository activation is a project resource, so it follows Pi's normal project trust; the patch
changes no other trust behavior. The integration patch:

- counts such an activation as a trust-requiring project resource, so Pi asks for trust at startup and loads the
  activation only while the checkout is trusted;
- counts it when a reload saves the implicit trust of a session that started without project resources, as upstream
  does for other project resources;
- ignores such an activation for trust under `--no-skills`, which keeps it from loading;
- copies the CLI `--skill` list per session and ignores `/skills` results that settle after `/new` replaces the session.

The [upstream manifest](../../pi-overlay/versions/1.9.0/upstream.json) pins the source release and npm package. The
builder compares the unmodified source build with the published runtime, enforces the 73-line integration budget, and
verifies the patched files against `patched.sha256`. The installer checks `baseline.sha256` and `baseline.absent`
before applying the patch, and upgrades the previously shipped `pre-anchored-paths` state in place. Do not apply it to
another Pi version.

```bash
node scripts/build-pi-patch.mjs --version 1.9.0
node scripts/build-pi-patch.mjs --version 1.9.0 --check
```

The patch tests use the repository's Pi 1.9.0 development dependency as the clean installation by default, and
never modify it:

```bash
node --test scripts/skills-catalog.test.mjs scripts/skills-patch-dispatch.test.mjs
```

The `pre-directory-scope` migration upgrades the preceding patch for this version in place.
