# Pi 1.9.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.9.0`. It uses the shared
[TypeScript overlay](../../pi-overlay), the CLI/RPC wrappers shared with Pi 1.6.0, and a
[version-specific integration patch](../../pi-overlay/versions/1.9.0/integration.patch).

Trusted project `.agents/skills/` directories appear in the catalog but stay inactive until enabled. Upstream Pi saves
project trust implicitly when a reload finds trust-requiring project resources that the session started without, and
a repository-relative activation added later would inherit that decision. The integration patch:

- treats a configured checkout-relative repository activation as a trust-requiring project resource at startup;
- never saves project trust implicitly on reload; the new resources load for the current session, and Pi asks for
  trust on the next launch;
- does not let trust that was granted implicitly (because startup found nothing that required it) activate
  checkout-relative repository entries; use `/trust` and restart Pi;
- treats trust as implicit in a `DefaultResourceLoader` whose host does not pass `projectTrustIsImplicit: false`, so an
  SDK session that made no trust decision does not load repository-relative skills;
- copies the CLI `--skill` list per session and ignores `/skills` results that settle after `/new` replaces the session.

The [upstream manifest](../../pi-overlay/versions/1.9.0/upstream.json) pins the source release and npm package. The
builder compares the unmodified source build with the published runtime, enforces the 81-line integration budget, and
verifies the patched files against `patched.sha256`. The installer checks `baseline.sha256` and `baseline.absent`
before applying the patch, and upgrades the previously shipped `pre-anchored-paths` state in place. Do not apply it to
another Pi version.

```bash
node scripts/build-pi-patch.mjs --version 1.9.0
node scripts/build-pi-patch.mjs --version 1.9.0 --check
```

To test against a clean Pi 1.9.0 installation without modifying it:

```bash
PI_SKILLS_TEST_VERSION=1.9.0 PI_SKILLS_TEST_PACKAGE_DIR=/path/to/clean/pi-package \
  node --test scripts/skills-catalog.test.mjs scripts/skills-patch-dispatch.test.mjs
```
