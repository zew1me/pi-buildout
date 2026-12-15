import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ANTIGRAVITY_MIN_USAGE_VERSION,
  ANTIGRAVITY_PROVIDER,
  AntigravityUsage,
  antigravityGroupMeter,
  antigravityPoolForModel,
  isNativeAntigravityModel,
  parseAgyVersion,
  parseAntigravityUsageOutput,
  resolveAntigravityBinary,
} from "./antigravity-usage.ts";

/** Resolves true once the process is gone. The runner returns when it signals the kill, not when the process exits. */
async function exited(/** @type {number} */ pid, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code === "ESRCH";
    }
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const NOW = Date.parse("2026-12-14T10:00:00Z");
const INTERVAL = 60_000;

function usageEnvelope({
  geminiWeekly = 0.51,
  gemini5h = 0.92,
  thirdPartyWeekly = 1,
  thirdParty5h = 1,
  weeklyReset = "2026-12-20T08:42:03Z",
  fiveHourReset = "2026-12-14T13:24:48Z",
  extra = {},
} = {}) {
  return JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: geminiWeekly, reset_time: weeklyReset },
              { id: "gemini-5h", window: "5h", remaining_fraction: gemini5h, reset_time: fiveHourReset },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: thirdPartyWeekly },
              { id: "3p-5h", window: "5h", remaining_fraction: thirdParty5h },
            ],
          },
        ],
      },
    },
    ...extra,
  });
}

/** What the module makes of a fake `agy usage` reply at the fixed clock. @param {Parameters<typeof usageEnvelope>[0]} options */
function parseAt(options) {
  return parseAntigravityUsageOutput(usageEnvelope(options), NOW, NOW, INTERVAL, "1.5.30");
}

test("recognizes only pi-antigravity-bridge models", () => {
  const model = { provider: ANTIGRAVITY_PROVIDER, baseUrl: "agy-bridge://antigravity", api: "agy-bridge" };
  assert.equal(isNativeAntigravityModel(model), true);
  assert.equal(isNativeAntigravityModel({ provider: "antigravity", baseUrl: "agy-bridge://antigravity" }), true);
  assert.equal(isNativeAntigravityModel({ ...model, baseUrl: "https://proxy.example/v1" }), false);
  assert.equal(isNativeAntigravityModel({ ...model, api: "google-generative-ai" }), false);
  assert.equal(isNativeAntigravityModel({ ...model, provider: "google" }), false);
  assert.equal(isNativeAntigravityModel({ provider: "antigravity" }), false);
  assert.equal(isNativeAntigravityModel(undefined), false);
});

test("resolves AGY_BIN safely and honors PI_ROUTER_ANTIGRAVITY_USAGE=0", () => {
  assert.equal(resolveAntigravityBinary({}), "agy");
  assert.equal(resolveAntigravityBinary({ AGY_BIN: " /usr/local/bin/agy " }), "/usr/local/bin/agy");
  assert.equal(resolveAntigravityBinary({ PI_ROUTER_ANTIGRAVITY_USAGE: "0" }), undefined);
  assert.equal(resolveAntigravityBinary({ AGY_BIN: "--malicious" }), undefined);
  assert.equal(resolveAntigravityBinary({ AGY_BIN: "agy\nrm" }), undefined);
});

test("enforces agy >= 1.5.22 without print-mode fallback", () => {
  assert.equal(ANTIGRAVITY_MIN_USAGE_VERSION, "1.5.22");
  assert.equal(parseAgyVersion("1.5.22\n"), "1.5.22");
  assert.equal(parseAgyVersion("agy version 1.5.30"), "1.5.30");
  assert.equal(parseAgyVersion("1.10.0"), "1.10.0");
  assert.equal(parseAgyVersion("1.5.21"), undefined);
  assert.equal(parseAgyVersion("1.4.2"), undefined);
  assert.equal(parseAgyVersion("dev build"), undefined);
});

test("parses per-pool usage, tolerates missing/epoch reset times, and ignores disabled buckets", () => {
  const stdout = `debug banner\n${usageEnvelope()}\n`;
  const parsed = parseAntigravityUsageOutput(stdout, NOW - 500, NOW, INTERVAL, "1.5.30");
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.snapshot.version, "1.5.30");
  assert.ok(Math.abs(parsed.snapshot.usedFraction - 0.49) < 1e-9);
  assert.ok(Math.abs((parsed.snapshot.pools.gemini?.usedFraction ?? 0) - 0.49) < 1e-9);
  assert.ok(Math.abs((parsed.snapshot.pools.gemini?.fiveHourFraction ?? 0) - 0.08) < 1e-9);
  assert.ok(Math.abs((parsed.snapshot.pools.gemini?.weeklyFraction ?? 0) - 0.49) < 1e-9);
  assert.equal(parsed.snapshot.pools["3p"]?.usedFraction, 0);
  assert.equal(parsed.snapshot.pools["3p"]?.resetAt, undefined);

  const disabledPayload = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-14T11:00:00Z" },
              {
                id: "gemini-unused",
                window: "weekly",
                remaining_fraction: 1,
                disabled: true,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });
  const exhausted = parseAntigravityUsageOutput(disabledPayload, NOW, NOW, INTERVAL, "1.5.30");
  assert.equal(exhausted.status, "ok");
  assert.equal(exhausted.snapshot.usedFraction, 1);
  assert.equal(exhausted.snapshot.pools.gemini?.exhaustedUntil, Date.parse("2026-12-14T11:00:00Z"));
});

test("rejects a reading whose reset has already passed, but keeps windows that schedule none", () => {
  // A used-up window whose reset has passed describes a window that has since renewed: do not cache it as exhausted.
  assert.equal(parseAt({ geminiWeekly: 0, weeklyReset: "2026-12-14T09:00:00Z" }).status, "invalid");
  // Like the Go and Codex parsers, any reported meter that cannot be trusted rejects the whole sample.
  assert.equal(parseAt({ fiveHourReset: "2026-12-14T09:59:59Z" }).status, "invalid");
  // Unused windows leave `reset_time` out (the shape of real output) or send the zero-value epoch.
  assert.equal(parseAt({}).status, "ok");
  assert.equal(parseAt({ thirdPartyWeekly: 1, weeklyReset: "1970-01-01T00:00:00Z" }).status, "ok");
});

test("rejects malformed buckets, empty groups, and billed model-turn envelopes", () => {
  assert.equal(
    parseAntigravityUsageOutput(
      JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }),
      NOW,
      NOW,
      INTERVAL,
      "1.5.30",
    ).status,
    "invalid",
  );
  assert.equal(
    parseAntigravityUsageOutput(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: { groups: [{ name: "Gemini", buckets: [{ id: "gemini-5h", remaining_fraction: "bad" }] }] },
        },
      }),
      NOW,
      NOW,
      INTERVAL,
      "1.5.30",
    ).status,
    "invalid",
  );
  assert.equal(
    parseAntigravityUsageOutput(usageEnvelope({ extra: { num_turns: 1 } }), NOW, NOW, INTERVAL, "1.5.30").status,
    "model-turn",
  );
  assert.equal(
    parseAntigravityUsageOutput(usageEnvelope({ extra: { conversation_id: "conv-1" } }), NOW, NOW, INTERVAL, "1.5.30")
      .status,
    "model-turn",
  );
  assert.equal(
    parseAntigravityUsageOutput(
      usageEnvelope({ extra: { denied_actions: [{ action: "run_command" }] } }),
      NOW,
      NOW,
      INTERVAL,
      "1.5.30",
    ).status,
    "model-turn",
  );
});

test("polls silent usage subcommand, caches version, sets AGY_CLI_DISABLE_AUTO_UPDATE, and formats display", async () => {
  let now = NOW;
  /** @type {import("./antigravity-usage.ts").AntigravityCommandSpec[]} */
  const specs = [];
  /** @type {import("./antigravity-usage.ts").AntigravitySnapshot[]} */
  const samples = [];
  const poll = new AntigravityUsage({
    now: () => now,
    onSample: (sample) => samples.push(sample),
    runCommand: async (spec) => {
      specs.push(spec);
      if (spec.args[0] === "--version") return { code: 0, stdout: "1.5.30\n", stderr: "", timedOut: false };
      return { code: 0, stdout: usageEnvelope(), stderr: "", timedOut: false };
    },
  });

  await Promise.all([
    poll.refresh(INTERVAL, "agy", { PATH: "/usr/bin" }),
    poll.refresh(INTERVAL, "agy", { PATH: "/usr/bin" }),
  ]);
  assert.equal(specs.length, 2);
  assert.deepEqual(specs[0]?.args, ["--version"]);
  assert.deepEqual(specs[1]?.args, ["usage", "--output-format", "json"]);
  assert.equal(specs[1]?.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(samples.length, 1);
  assert.ok(Math.abs((poll.snapshot("agy")?.usedFraction ?? 0) - 0.49) < 1e-9);
  assert.equal(
    poll.display("agy"),
    "Antigravity CLI quota (host account): Gemini 49% used (5h 8%, weekly 49%), Claude/GPT 0% used (5h 0%, weekly 0%)",
  );

  // Throttled within interval; second poll reuses cached --version.
  await poll.refresh(INTERVAL, "agy");
  assert.equal(specs.length, 2);
  now += INTERVAL;
  await poll.refresh(INTERVAL, "agy");
  assert.equal(specs.length, 3);
  assert.deepEqual(specs[2]?.args, ["usage", "--output-format", "json"]);
});

test("reports the pool a model draws on, so one pool's exhaustion never speaks for the other", async () => {
  assert.equal(antigravityPoolForModel("gemini-4-neon"), "gemini");
  assert.equal(antigravityPoolForModel("Gemini-Pro-Orchestrator"), "gemini");
  assert.equal(antigravityPoolForModel("claude-opus-5-5"), "3p");
  assert.equal(antigravityPoolForModel("gpt-oss-120b"), "3p");

  const poll = new AntigravityUsage({
    now: () => NOW,
    runCommand: async (spec) =>
      spec.args[0] === "--version"
        ? { code: 0, stdout: "1.5.30", stderr: "", timedOut: false }
        : {
            code: 0,
            // Gemini has room (weekly 20 % used); the Claude/GPT pool is out for the week.
            stdout: usageEnvelope({ geminiWeekly: 0.8, gemini5h: 0.9, thirdPartyWeekly: 0, thirdParty5h: 0.5 }),
            stderr: "",
            timedOut: false,
          },
  });
  assert.equal(poll.fractionFor("agy", "gemini-4-neon"), undefined, "no sample yet");
  await poll.refresh(INTERVAL, "agy");
  assert.ok(Math.abs((poll.fractionFor("agy", "gemini-4-neon") ?? 1) - 0.2) < 1e-9);
  assert.equal(poll.fractionFor("agy", "claude-opus-5-5"), 1);
  // A different binary is a different login: the sample is dropped, not reused.
  assert.equal(poll.fractionFor("/other/agy", "gemini-4-neon"), undefined);
  assert.equal(poll.fractionFor(undefined, "gemini-4-neon"), undefined);
});

test("derives a group's meter only from the pools its routed models draw on", () => {
  /** @param {Parameters<typeof antigravityGroupMeter>[0]["pools"]} pools */
  const snapshot = (pools) => ({
    requestedAt: NOW,
    sampledAt: NOW,
    validUntil: NOW + 1,
    version: "1.5.30",
    usedFraction: 1,
    pools,
  });
  const gemini = { usedFraction: 0.99, exhaustedUntil: NOW + 5_000 };
  const thirdParty = { usedFraction: 0.2 };
  const both = snapshot({ gemini, "3p": thirdParty });

  // Gemini is the only pool routed: it speaks for the group, whatever the Claude/GPT pool says.
  assert.deepEqual(antigravityGroupMeter(both, ["gemini-4-neon", "gemini-4-carbon"]), {
    fraction: 0.99,
    requestedAt: NOW,
    exhaustedUntil: NOW + 5_000,
  });
  // Claude/GPT is the only pool routed: a used-up Gemini pool must not speak for it.
  assert.deepEqual(antigravityGroupMeter(both, ["claude-sonnet-5-5"]), { fraction: 0.2, requestedAt: NOW });
  // Both are routed and one has room: the group has room, so a hold lifts (the used-up pool's models stay excluded by
  // their own fraction), and no reset is offered to extend it with.
  assert.deepEqual(antigravityGroupMeter(both, ["gemini-4-neon", "claude-sonnet-5-5"]), {
    fraction: 0.2,
    requestedAt: NOW,
  });
  // Both are routed and both used up: the group is out until the first pool frees up.
  const bothOut = snapshot({ gemini, "3p": { usedFraction: 1, exhaustedUntil: NOW + 3_000 } });
  assert.deepEqual(antigravityGroupMeter(bothOut, ["gemini-4-neon", "claude-sonnet-5-5"]), {
    fraction: 0.99,
    requestedAt: NOW,
    exhaustedUntil: NOW + 3_000,
  });
  // A used-up pool whose reset is unknown offers no end to extend a hold to.
  const unknownReset = snapshot({ gemini, "3p": { usedFraction: 1 } });
  assert.equal(antigravityGroupMeter(unknownReset, ["gemini-4-neon", "claude-sonnet-5-5"])?.exhaustedUntil, undefined);
  // A routed pool missing from the reading is unmeasured, not used up: it may have room, so a used-up Gemini pool alone
  // cannot say the group is out and extend its hold. Room in the measured pool can still lift one.
  assert.equal(antigravityGroupMeter(snapshot({ gemini }), ["gemini-4-neon", "claude-sonnet-5-5"]), undefined);
  assert.deepEqual(
    antigravityGroupMeter(snapshot({ gemini: { usedFraction: 0.2 } }), ["gemini-4-neon", "claude-sonnet-5-5"]),
    { fraction: 0.2, requestedAt: NOW },
  );
  // Nothing routed, or no routed pool in the reading: no signal.
  assert.equal(antigravityGroupMeter(both, []), undefined);
  assert.equal(antigravityGroupMeter(snapshot({ gemini }), ["claude-sonnet-5-5"]), undefined);
});

test("never polls sooner than the configured interval, even when a window resets sooner", async () => {
  let now = NOW;
  let usageCalls = 0;
  const poll = new AntigravityUsage({
    now: () => now,
    runCommand: async (spec) => {
      if (spec.args[0] === "--version") return { code: 0, stdout: "1.5.30", stderr: "", timedOut: false };
      usageCalls++;
      // The 5-hour window resets five seconds from now, every time it is asked.
      const stdout = usageEnvelope({ fiveHourReset: new Date(now + 5_000).toISOString() });
      return { code: 0, stdout, stderr: "", timedOut: false };
    },
  });
  await poll.refresh(INTERVAL, "agy");
  assert.equal(usageCalls, 1);
  now += 6_000;
  assert.equal(poll.snapshot("agy"), undefined, "the sample expires at the reset");
  await poll.refresh(INTERVAL, "agy");
  assert.equal(usageCalls, 1, "a reset must not shorten the interval between CLI calls");
  now += INTERVAL;
  await poll.refresh(INTERVAL, "agy");
  assert.equal(usageCalls, 2);
});

test("latches unsupported binaries (< 1.5.22 or model-turn) and backs off on signed-out responses", async () => {
  let now = NOW;
  let versionCalls = 0;
  const oldPoll = new AntigravityUsage({
    now: () => now,
    runCommand: async () => {
      versionCalls++;
      return { code: 0, stdout: "1.5.21\n", stderr: "", timedOut: false };
    },
  });
  await oldPoll.refresh(INTERVAL, "agy");
  now += INTERVAL;
  await oldPoll.refresh(INTERVAL, "agy");
  assert.equal(versionCalls, 1);
  assert.equal(oldPoll.display("agy"), undefined);

  /** @type {string[]} */
  const rejected = [];
  let usageCalls = 0;
  let signedOut = true;
  const authPoll = new AntigravityUsage({
    now: () => now,
    onAuthRejected: (bin) => rejected.push(bin),
    runCommand: async (spec) => {
      if (spec.args[0] === "--version") return { code: 0, stdout: "1.5.30\n", stderr: "", timedOut: false };
      usageCalls++;
      if (signedOut) {
        return { code: 1, stdout: "", stderr: "Error: Please sign in to view account usage.", timedOut: false };
      }
      return { code: 0, stdout: usageEnvelope({ geminiWeekly: 0.8 }), stderr: "", timedOut: false };
    },
  });
  await authPoll.refresh(INTERVAL, "agy");
  assert.deepEqual(rejected, ["agy"]);
  assert.equal(authPoll.snapshot("agy")?.usedFraction, undefined);
  now += INTERVAL;
  await authPoll.refresh(INTERVAL, "agy");
  assert.equal(usageCalls, 1); // Backed off past a normal interval.
  now += 5 * 60_000;
  signedOut = false;
  await authPoll.refresh(INTERVAL, "agy");
  assert.equal(usageCalls, 2);
  assert.ok(Math.abs((authPoll.snapshot("agy")?.usedFraction ?? 0) - 0.2) < 1e-9);
});

test("clears live sample on failure, expiration, binary switch, or stop()", async () => {
  let now = NOW;
  let fail = false;
  const poll = new AntigravityUsage({
    now: () => now,
    runCommand: async (spec) => {
      if (spec.args[0] === "--version") return { code: 0, stdout: "1.5.30\n", stderr: "", timedOut: false };
      if (fail) return { code: 1, stdout: "", stderr: "network error", timedOut: false };
      // As the real CLI does, report the 5-hour window's reset ahead of the current time.
      return {
        code: 0,
        stdout: usageEnvelope({ fiveHourReset: new Date(now + 90_000).toISOString() }),
        stderr: "",
        timedOut: false,
      };
    },
  });
  await poll.refresh(INTERVAL, "agy");
  assert.ok(poll.display("agy"));
  assert.equal(poll.display("/other/agy"), undefined);
  assert.equal(poll.display("agy"), undefined);

  await poll.refresh(INTERVAL, "agy");
  assert.ok(poll.display("agy"));
  now += 90_000;
  assert.equal(poll.display("agy"), undefined);

  await poll.refresh(INTERVAL, "agy");
  assert.ok(poll.display("agy"));
  now += INTERVAL;
  fail = true;
  await poll.refresh(INTERVAL, "agy");
  assert.equal(poll.display("agy"), undefined);

  poll.stop();
  assert.equal(poll.snapshot("agy"), undefined);
});

test("default spawn runner executes a real script with AGY_CLI_DISABLE_AUTO_UPDATE and respects timeout", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "router-agy-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, "fake-agy");
  await writeFile(
    scriptPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.5.30"
  exit 0
fi
if [ "$AGY_CLI_DISABLE_AUTO_UPDATE" != "true" ]; then
  exit 9
fi
echo '${usageEnvelope({ geminiWeekly: 0.75, gemini5h: 0.9 })}'
`,
  );
  await chmod(scriptPath, 0o755);

  const poll = new AntigravityUsage({ now: () => NOW });
  await poll.refresh(INTERVAL, scriptPath);
  assert.ok(Math.abs((poll.snapshot(scriptPath)?.usedFraction ?? 0) - 0.25) < 1e-9);
  assert.equal(
    poll.display(scriptPath),
    "Antigravity CLI quota (host account): Gemini 25% used (5h 10%, weekly 25%), Claude/GPT 0% used (5h 0%, weekly 0%)",
  );

  const slowPath = join(dir, "slow-agy");
  const pidPath = join(dir, "slow-agy.pid");
  await writeFile(
    slowPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.5.30"
  exit 0
fi
echo $$ > "${pidPath}"
sleep 20
`,
  );
  await chmod(slowPath, 0o755);
  const timedPoll = new AntigravityUsage({ now: () => NOW, timeoutMs: 100 });
  const startedAt = Date.now();
  await timedPoll.refresh(INTERVAL, slowPath);
  // The timeout ended the poll long before the script's own 20 s, and it killed the script rather than abandoning it.
  assert.ok(Date.now() - startedAt < 10_000, "usage command should be stopped at timeoutMs");
  const pid = Number((await readFile(pidPath, "utf8")).trim());
  assert.ok(pid > 0);
  assert.equal(await exited(pid), true, "the timed-out usage command should be killed, not abandoned");
  assert.equal(timedPoll.snapshot(slowPath), undefined);
});
