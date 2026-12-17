import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildKickoffPrompt, ManagedSubagent, parseSessionStats } from "./rpc.ts";

const mockPath = fileURLToPath(new URL("./mock-rpc-child.mjs", import.meta.url));
/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("fresh kickoff omits the context wrapper when compaction is unavailable", () => {
  assert.equal(buildKickoffPrompt("Do the task", ""), "Task:\nDo the task");
  assert.match(buildKickoffPrompt("Do the task", "seed"), /<context>\nseed\n<\/context>/);
});

test("session stats parser validates and normalizes RPC data", () => {
  assert.equal(parseSessionStats(null), undefined);
  assert.deepEqual(
    parseSessionStats({
      tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
      cost: 0.25,
      contextUsage: { tokens: null, contextWindow: 8_000, percent: null },
    }),
    {
      tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 },
      cost: 0.25,
      contextUsage: { tokens: null, contextWindow: 8_000, percent: null },
    },
  );
});

test("managed child starts, streams a bounded transcript, accepts more work, and stops", async (t) => {
  const child = new ManagedSubagent({
    id: "child123",
    name: "test-child",
    task: "COMPACT do the task",
    model: "test/model",
    effort: "high",
    contextSummary: "relevant parent context",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "classified",
    classificationRationale: "test choice",
  });
  t.after(async () => child.stop());

  await child.start();
  assert.ok(["running", "idle"].includes(child.snapshot().state));
  assert.equal(await child.waitForIdle(500), true);
  await child.refresh();
  let snapshot = child.snapshot();
  assert.equal(snapshot.state, "idle");
  assert.equal(snapshot.contextMode, "task_compacted");
  assert.equal(snapshot.sessionFile, "/tmp/mock-child.jsonl");
  assert.equal(snapshot.lastAssistantText, "answer-1");
  assert.match(snapshot.transcriptTail, /answer-1/);
  assert.equal(snapshot.compactions, 1);
  assert.equal(snapshot.stats?.tokens.total, 175);
  assert.equal(snapshot.stats?.contextUsage?.percent, 2);

  await child.followUp("do one more thing");
  await sleep(40);
  snapshot = child.snapshot();
  assert.equal(snapshot.lastAssistantText, "answer-2");
  assert.equal(snapshot.turns, 2);

  const stop = child.stop();
  const lateFollowUp = child.followUp("must not restart");
  await stop;
  await assert.rejects(lateFollowUp, /stopped.*cannot accept messages/);
  await child.stop();
  assert.equal(child.snapshot().state, "stopped");
});

test("no-context managed child reports its mode and starts task-only", async (t) => {
  const child = new ManagedSubagent({
    id: "no-context",
    name: "task-only",
    task: "Do the task",
    model: "test/model",
    effort: "off",
    contextMode: "none",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();
  assert.equal(await child.waitForIdle(500), true);
  assert.equal(child.snapshot().contextMode, "none");
  assert.match(child.snapshot().transcriptTail, /answer-1/);
});

test("RPC timeouts include child diagnostics and stderr", async (t) => {
  const child = new ManagedSubagent({
    id: "timeout123",
    name: "timeout-child",
    task: "do the task",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();

  const testOnlyChild =
    /** @type {{ request: (command: Record<string, unknown>, timeoutMs: number) => Promise<unknown> }} */ (
      /** @type {unknown} */ (child)
    );
  await assert.rejects(testOnlyChild.request({ type: "timeout" }, 100), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /RPC timeout/);
    assert.match(error.message, /child=timeout123/);
    assert.match(error.message, /pid=\d+/);
    assert.match(error.message, /model=test\/model/);
    assert.match(error.message, /exitCode=pending/);
    assert.match(error.message, /signal=none/);
    assert.match(error.message, /mock timeout diagnostic/);
    return true;
  });
});

test("synchronous RPC write failures include diagnostics and retire the pending request", async (t) => {
  const child = new ManagedSubagent({
    id: "write123",
    name: "write-failure-child",
    task: "do the task",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();

  const testOnlyChild =
    /** @type {{
     * request: (command: Record<string, unknown>, timeoutMs: number) => Promise<unknown>,
     * proc: import("node:child_process").ChildProcessWithoutNullStreams,
     * pending: Map<string, unknown>
     * }} */ (/** @type {unknown} */ (child));
  for (const failure of [new Error("mock synchronous write failure"), "mock non-Error write failure"]) {
    const write = t.mock.method(testOnlyChild.proc.stdin, "write", () => {
      throw failure;
    });
    try {
      await assert.rejects(testOnlyChild.request({ type: "get_state" }, 1_000), (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /RPC write failure for "get_state"/);
        assert.match(error.message, /mock .*write failure/);
        assert.match(error.message, /child=write123/);
        assert.match(error.message, /pid=\d+/);
        assert.match(error.message, /model=test\/model/);
        assert.match(error.message, /exitCode=pending/);
        assert.match(error.message, /signal=none/);
        return true;
      });
      assert.equal(testOnlyChild.pending.size, 0, "a failed write must not leave a request waiting for timeout");
    } finally {
      write.mock.restore();
    }
  }
  await child.refresh();
  assert.equal(child.snapshot().error, undefined, "a write failure alone must not fail the child");
});

test("unexpected child exits include process diagnostics and stderr", async (t) => {
  const child = new ManagedSubagent({
    id: "exit123",
    name: "exit-child",
    task: "EXIT_UNEXPECTED",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());

  await assert.rejects(child.start(), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /process closed unexpectedly/);
    assert.match(error.message, /child=exit123/);
    assert.match(error.message, /pid=\d+/);
    assert.match(error.message, /model=test\/model/);
    assert.match(error.message, /exitCode=17/);
    assert.match(error.message, /signal=none/);
    assert.match(error.message, /mock child fatal diagnostic/);
    return true;
  });
  assert.match(child.snapshot().error ?? "", /process closed unexpectedly/);
  assert.match(child.snapshot().stderr ?? "", /mock child fatal diagnostic/);
});

test("signal-terminated child exits do not report a pending exit code", async (t) => {
  const child = new ManagedSubagent({
    id: "signal123",
    name: "signal-child",
    task: "SIGNAL_UNEXPECTED",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());

  await assert.rejects(child.start(), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /process closed unexpectedly/);
    assert.match(error.message, /exitCode=none/);
    assert.match(error.message, /signal=SIGKILL/);
    assert.doesNotMatch(error.message, /exitCode=pending/);
    assert.match(error.message, /mock child signal diagnostic/);
    return true;
  });
});

test("managed child accepts Pi-sized image event lines above four MiB", async (t) => {
  const child = new ManagedSubagent({
    id: "large123",
    name: "large-line-child",
    task: "LARGE_RPC_LINE",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());

  await child.start();
  assert.equal(await child.waitForIdle(2_000), true);
  const snapshot = child.snapshot();
  assert.equal(snapshot.state, "idle");
  assert.equal(snapshot.lastAssistantText, "large response accepted");
  assert.equal(snapshot.transcriptTail.length, 120_000);
  assert.match(snapshot.transcriptTail, /^x+$/);
  assert.equal(snapshot.error, undefined);
});

test("interrupt aborts an active child without accepting its delayed answer", async (t) => {
  const child = new ManagedSubagent({
    id: "interrupt1",
    name: "interrupt-child",
    task: "SLOW_WAIT",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());

  await child.start();
  assert.equal(child.snapshot().state, "running");
  await child.interrupt();
  assert.equal(await child.waitForIdle(500), true);
  assert.equal(child.snapshot().state, "idle");
  await sleep(200);
  assert.equal(child.snapshot().lastAssistantText, undefined);
  assert.doesNotMatch(child.snapshot().transcriptTail, /answer-/);
});

test("only a completed non-empty response for the current operation is the final answer", async (t) => {
  const working = new ManagedSubagent({
    id: "final1",
    name: "final-child",
    task: "WORKING_THEN_EMPTY",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => working.stop());
  await working.start();
  assert.equal(await working.waitForIdle(2_000), true);
  assert.equal(working.snapshot().lastAssistantText, "working-note", "diagnostic text is kept");
  assert.equal(working.snapshot().finalAssistantText, undefined, "working text before an empty final is not final");

  const followed = new ManagedSubagent({
    id: "final2",
    name: "followed-child",
    task: "normal task",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => followed.stop());
  await followed.start();
  assert.equal(await followed.waitForIdle(2_000), true);
  assert.equal(followed.snapshot().finalAssistantText, "answer-1");
  await followed.followUp("SLOW_WAIT");
  assert.equal(followed.snapshot().finalAssistantText, undefined, "new work clears the previous answer");
  await followed.interrupt();
  assert.equal(await followed.waitForIdle(500), true);
  await sleep(200);
  assert.equal(followed.snapshot().finalAssistantText, undefined, "an interrupted follow-up has no final answer");

  const racing = new ManagedSubagent({
    id: "final3",
    name: "racing-child",
    task: "SLOW_WAIT LATE_FINAL",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => racing.stop());
  await racing.start();
  await racing.interrupt();
  assert.equal(await racing.waitForIdle(500), true);
  await sleep(50);
  assert.equal(racing.snapshot().lastAssistantText, "late-answer", "the racing message is still a diagnostic");
  assert.equal(racing.snapshot().finalAssistantText, undefined, "a message racing the abort is not the answer");
});

// Pi removes a delivered entry from its queue before announcing the user message.
/** @param {"followUp" | "steer"} action @param {string} text */
const start = (action, text) => [
  ...(action === "followUp" ? [{ type: "agent_start" }] : []),
  { type: "queue_update", steering: [], followUp: [] },
  { type: "message_start", message: { role: "user", content: [{ type: "text", text }] } },
];
/** @param {string} text */
const finish = (text) => [
  { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } },
  { type: "agent_settled" },
];

/** @param {ManagedSubagent} child @param {string | undefined} expected */
async function assertWaits(child, expected) {
  for (let wait = 0; wait < 2; wait++) {
    assert.equal(await child.waitForIdle(500), true);
    assert.equal(child.snapshot().finalAssistantText, expected);
  }
}

for (const action of /** @type {const} */ (["followUp", "steer"])) {
  test(`${action} after an abort timeout accepts only the queued work's final answer`, async (t) => {
    const child = new ManagedSubagent({
      id: `abort-timeout-${action}`,
      name: "abort-timeout-child",
      task: "ABORT_TIMEOUT",
      model: "test/model",
      effort: "off",
      contextSummary: "",
      cwd: process.cwd(),
      command: process.execPath,
      args: [mockPath],
      env: { ...process.env },
      classification: "explicit",
    });
    t.after(async () => child.stop());
    await child.start();
    await child.interrupt();
    await child.refresh();
    assert.equal(child.snapshot().state, "running", "the child is still running after abort returns");
    await child[action]("new queued task");
    assert.equal(await child.waitForIdle(10), false);
    assert.equal(child.snapshot().lastAssistantText, "late-answer", "late text remains diagnostic");
    assert.equal(child.snapshot().finalAssistantText, undefined, "queueing must not admit the old answer");

    const testOnlyChild = /** @type {any} */ (child);
    await testOnlyChild.request({ type: "finish_queued" });
    for (let wait = 0; wait < 2; wait++) {
      assert.equal(await child.waitForIdle(500), true);
      assert.equal(child.snapshot().finalAssistantText, "queued-answer");
    }
  });

  test(`${action} after an abort timeout recovers input that Pi transforms before queueing`, async (t) => {
    const { child, request } = await timedOutAbortChild(t);
    await child[action]("EXPAND_QUEUE task");
    await request({
      type: "emit_events",
      events: [...start(action, "expanded: EXPAND_QUEUE task"), ...finish("queued-answer")],
    });
    await assertWaits(child, "queued-answer");
  });

  test(`${action} after an abort timeout ignores queue entries that predate the interrupt`, async (t) => {
    const { child, request } = await timedOutAbortChild(t, {
      before: [{ type: "queue_update", steering: [], followUp: ["pre-interrupt task"] }],
    });
    await child[action]("new queued task");
    // The acknowledgement can precede the announcement; the claim waits for the next new entry.
    await request({
      type: "emit_events",
      events: [
        { type: "queue_update", steering: [], followUp: ["pre-interrupt task", "transformed task"] },
        ...start(action, "pre-interrupt task"),
        ...finish("old-answer"),
      ],
    });
    await assertWaits(child, undefined);
    await request({ type: "emit_events", events: [...start(action, "transformed task"), ...finish("queued-answer")] });
    await assertWaits(child, "queued-answer");
  });

  test(`${action} queue timeout keeps recovery open for late acceptance`, async (t) => {
    const { child, request } = await timedOutAbortChild(t, { queueTimeoutMs: 25 });
    await assert.rejects(child[action]("HOLD_QUEUE task"), /RPC timeout/);
    await request({
      type: "emit_events",
      events: [
        { type: "queue_update", steering: [], followUp: ["expanded: HOLD_QUEUE task"] },
        ...start(action, "expanded: HOLD_QUEUE task"),
        ...finish("queued-answer"),
      ],
    });
    await assertWaits(child, "queued-answer");
  });

  test(`${action} explicitly rejected by the child cannot restore answer eligibility`, async (t) => {
    const { child, request } = await timedOutAbortChild(t);
    await assert.rejects(child[action]("REJECT_QUEUE task"), /mock queue rejection/);
    await request({ type: "emit_events", events: [...start(action, "REJECT_QUEUE task"), ...finish("old-answer")] });
    await assertWaits(child, undefined);
  });

  test(`${action} handled input cannot recover a pre-interrupt entry with identical text`, async (t) => {
    const text = "duplicate task";
    const { child, request } = await timedOutAbortChild(t, {
      before: [{ type: "queue_update", steering: [], followUp: [text] }],
    });
    await request({ type: "set_queue_disposition", disposition: "handled" });
    await child[action](text);
    await request({ type: "emit_events", events: [...start(action, text), ...finish("old-answer")] });
    await assertWaits(child, undefined);
  });

  for (const disposition of ["handled", "rejected"]) {
    for (const announced of [true, false]) {
      test(`${action} ${disposition} duplicate preserves accepted recovery (announced: ${announced})`, async (t) => {
        const { child, request } = await timedOutAbortChild(t);
        const text = "duplicate task";
        await child[action](text);
        if (announced) {
          await request({ type: "emit_events", events: [{ type: "queue_update", steering: [], followUp: [text] }] });
        }
        await request({ type: "set_queue_disposition", disposition });
        const duplicate = child[action](text);
        if (disposition === "rejected") await assert.rejects(duplicate, /mock queue rejection/);
        else await duplicate;
        await request({ type: "emit_events", events: [...start(action, text), ...finish("queued-answer")] });
        await assertWaits(child, "queued-answer");
      });
    }
  }

  for (const rejected of [true, false]) {
    for (const startDuring of [true, false]) {
      const outcome = rejected ? "recovers after a rejected retry" : "stays interrupted after a successful retry";
      test(`${action} queued after an abort timeout ${outcome} (start ${startDuring ? "during" : "after"} retry)`, async (t) => {
        const { child, request } = await timedOutAbortChild(t);
        await child[action]("new queued task");
        const retry = child.interrupt();
        const settled = rejected ? assert.rejects(retry, /mock abort failure/) : retry;
        await Promise.resolve();
        await request({ type: "get_state" });
        await request({
          type: "emit_events",
          events: [
            // A completion from the interrupted run precedes the queued work.
            ...finish("late-answer").slice(0, 1),
            ...(startDuring ? start(action, "new queued task") : []),
          ],
        });
        await request({ type: "release_abort", success: !rejected });
        await settled;
        assert.equal(child.snapshot().finalAssistantText, undefined, "the interrupted run's completion stays hidden");
        await request({
          type: "emit_events",
          events: [...(startDuring ? [] : start(action, "new queued task")), ...finish("queued-answer")],
        });
        await assertWaits(child, rejected ? "queued-answer" : undefined);
      });
    }
  }
}

/**
 * Leave a running child guarded by an abort that timed out.
 * @param {import('node:test').TestContext} t
 * @param {{ before?: unknown[], queueTimeoutMs?: number }} [options]
 */
async function timedOutAbortChild(t, options = {}) {
  const held = await heldAbortChild(t, "SLOW_WAIT HOLD_ABORT HOLD_RUNNING");
  const { child, driver, request } = held;
  if (options.before) await request({ type: "emit_events", events: options.before });
  let abortTimeouts = 1;
  driver.request = (command, timeoutMs) => {
    if (command.type === "abort" && abortTimeouts-- > 0) return request(command, 25);
    if (options.queueTimeoutMs && (command.type === "steer" || command.type === "follow_up")) {
      return request(command, options.queueTimeoutMs);
    }
    return request(command, timeoutMs);
  };
  await assert.rejects(child.interrupt(), /RPC timeout/);
  return held;
}

test("wait times out without stopping the child", async (t) => {
  const child = new ManagedSubagent({
    id: "slow123",
    name: "slow-child",
    task: "SLOW_WAIT",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();
  assert.equal(await child.waitForIdle(10), false);
  assert.equal(child.snapshot().state, "running");
  assert.equal(child.snapshot().currentTool?.name, "bash");
  assert.equal(await child.waitForIdle(500), true);
  assert.equal(child.snapshot().lastAssistantText, "answer-1");
  assert.equal(child.snapshot().currentTool, undefined);
});

test("failed interrupt restores the child's prior state", async (t) => {
  const child = new ManagedSubagent({
    id: "abortfail1",
    name: "abort-failure-child",
    task: "SLOW_WAIT ABORT_FAIL",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();
  await assert.rejects(child.interrupt(), /mock abort failure/);
  assert.equal(child.snapshot().state, "running");
  assert.equal(await child.waitForIdle(2_000), true);
  assert.equal(child.snapshot().finalAssistantText, "answer-1", "completion after rejection is still genuine");
});

test("completion before explicit abort rejection remains available to repeated waits", async (t) => {
  const child = new ManagedSubagent({
    id: "abort-completion",
    name: "abort-completion",
    task: "SLOW_WAIT LATE_FINAL ABORT_FAIL",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();
  await assert.rejects(child.interrupt(), /mock abort failure/);
  assert.equal(child.snapshot().state, "idle", "completion settled before the rejection");
  assert.equal(child.snapshot().lastAssistantText, "late-answer", "completion reached the message handler");
  for (let wait = 0; wait < 2; wait++) {
    assert.equal(await child.waitForIdle(500), true);
    assert.equal(child.snapshot().finalAssistantText, "late-answer");
  }
  await child.followUp("WORKING_THEN_EMPTY");
  assert.equal(child.snapshot().finalAssistantText, undefined, "new work clears the recovered answer");
  assert.equal(await child.waitForIdle(2_000), true);
  assert.equal(child.snapshot().finalAssistantText, undefined, "an empty final cannot reuse the recovered answer");
});

/** @param {import('node:test').TestContext} t @param {string} [task] */
async function heldAbortChild(t, task = "SLOW_WAIT LATE_FINAL HOLD_ABORT") {
  const child = new ManagedSubagent({
    id: "held-abort",
    name: "held-abort",
    task,
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  const driver =
    /** @type {{ request: (command: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> }} */ (
      /** @type {unknown} */ (child)
    );
  const request = driver.request.bind(child);
  await child.start();
  return { child, driver, request };
}

for (const success of [true, false]) {
  test(`provisional completion stays hidden until abort ${success ? "success discards" : "rejection restores"} it`, async (t) => {
    const { child, request } = await heldAbortChild(t);
    const interruption = child.interrupt();
    const outcome = success ? interruption : assert.rejects(interruption, /mock abort failure/);
    // interrupt is serialized through a microtask; the subsequent RPC is a wire-order barrier.
    await Promise.resolve();
    await request({ type: "get_state" });
    assert.equal(child.snapshot().lastAssistantText, "late-answer");
    for (let wait = 0; wait < 2; wait++) {
      assert.equal(await child.waitForIdle(500), true);
      assert.equal(child.snapshot().finalAssistantText, undefined, "pending abort never publishes provisional text");
    }
    await request({ type: "release_abort", success });
    await outcome;
    for (let wait = 0; wait < 2; wait++) {
      assert.equal(await child.waitForIdle(500), true);
      assert.equal(child.snapshot().finalAssistantText, success ? undefined : "late-answer");
    }
  });
}

test("late completion and rejected retry cannot revive a successfully interrupted operation", async (t) => {
  const { child, request } = await heldAbortChild(t);
  const interruption = child.interrupt();
  await Promise.resolve();
  await request({ type: "release_abort", success: true });
  await interruption;
  await request({
    type: "emit_events",
    events: [
      { type: "agent_start" },
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "after-abort" }], stopReason: "stop" },
      },
      { type: "agent_settled" },
    ],
  });
  assert.equal(child.snapshot().lastAssistantText, "after-abort");
  assert.equal(child.snapshot().finalAssistantText, undefined);
  await request({ type: "emit_events", events: [{ type: "agent_start" }] });
  const retry = assert.rejects(child.interrupt(), /mock abort failure/);
  await Promise.resolve();
  await request({ type: "release_abort", success: false });
  await retry;
  assert.equal(child.snapshot().finalAssistantText, undefined, "a failed retry does not undo an earlier abort");
  await child.followUp("normal new operation");
  assert.equal(child.snapshot().finalAssistantText, undefined);
  assert.equal(await child.waitForIdle(2_000), true);
  assert.equal(child.snapshot().finalAssistantText, "answer-2", "only new work clears the interrupt guard");
});

test("abort timeout and its late rejection never promote provisional completion into new work", async (t) => {
  const { child, driver, request } = await heldAbortChild(t);
  driver.request = (command, timeoutMs) => request(command, command.type === "abort" ? 150 : timeoutMs);
  const outcome = assert.rejects(child.interrupt(), /RPC timeout/);
  await Promise.resolve();
  await request({ type: "get_state" });
  assert.equal(child.snapshot().lastAssistantText, "late-answer");
  await outcome;
  assert.equal(child.snapshot().finalAssistantText, undefined);
  await child.followUp("SLOW_WAIT");
  await request({ type: "release_abort", success: false });
  assert.equal(
    child.snapshot().finalAssistantText,
    undefined,
    "a stale abort response cannot restore the prior answer",
  );
  assert.equal(await child.waitForIdle(2_000), true);
  assert.equal(child.snapshot().finalAssistantText, "answer-2");
});

test("stopping during an abort never promotes its provisional answer", async (t) => {
  const { child, request } = await heldAbortChild(t);
  const outcome = assert.rejects(child.interrupt(), /was stopped/);
  await Promise.resolve();
  await request({ type: "get_state" });
  assert.equal(child.snapshot().lastAssistantText, "late-answer");
  await child.stop();
  await outcome;
  assert.equal(child.snapshot().state, "stopped");
  assert.equal(child.snapshot().finalAssistantText, undefined);
});

test("new starts and non-final messages invalidate provisional completion before abort rejection", async (t) => {
  for (const events of [
    [{ type: "agent_start" }, { type: "agent_settled" }],
    [{ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } }],
    [
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "toolUse" },
      },
    ],
    [
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted" },
      },
    ],
  ]) {
    const { child, request } = await heldAbortChild(t);
    const outcome = assert.rejects(child.interrupt(), /mock abort failure/);
    await Promise.resolve();
    await request({ type: "emit_events", events });
    await request({ type: "release_abort", success: false });
    await outcome;
    assert.equal(child.snapshot().finalAssistantText, undefined);
    await child.stop();
  }
});

test("aborted compaction is not counted, and wait on a settled child returns at once", async (t) => {
  const child = new ManagedSubagent({
    id: "abort123",
    name: "abort-child",
    task: "ABORTED_COMPACT do the task",
    model: "test/model",
    effort: "off",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();
  assert.equal(await child.waitForIdle(500), true);
  assert.equal(child.snapshot().compactions, 0);
  // A child that has already settled resolves the next wait synchronously.
  const before = Date.now();
  assert.equal(await child.waitForIdle(5_000), true);
  assert.ok(Date.now() - before < 200);
});

test("cleanup liveness probes distinguish absence from permission errors", (t) => {
  const probe = /** @type {{ pidIsAlive: (pid: number) => boolean }} */ (
    /** @type {unknown} */ (ManagedSubagent.prototype)
  );
  for (const code of ["ESRCH", "EPERM", "EACCES"]) {
    const mock = t.mock.method(process, "kill", () => {
      throw Object.assign(new Error(code), { code });
    });
    assert.equal(probe.pidIsAlive(-123), code !== "ESRCH", code);
    mock.mock.restore();
  }
});

/** @param {() => boolean} predicate @param {number} timeoutMs @param {string} message */
async function waitUntil(predicate, timeoutMs, message) {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, message);
    await sleep(25);
  }
}

// The second regression exercises an owned Unix process group. Windows has no
// such group; its normal-stop test below instead exercises taskkill /T cleanup.
for (const crashBeforeTreeSample of process.platform === "win32" ? [false] : [false, true]) {
  const title = crashBeforeTreeSample
    ? "stop escalates an owned group even when the root exits before its descendants are sampled"
    : "stop terminates descendant processes, not only the Pi child";
  test(title, { timeout: 45_000 }, async () => {
    const token = randomUUID();
    const sockets = new Set();
    let descendantPid = 0;
    let descendantClosed = false;
    let sigterms = 0;
    const server = createServer((socket) => {
      sockets.add(socket);
      const lines = readline.createInterface({ input: socket });
      lines.on("line", (line) => {
        const event = JSON.parse(line);
        if (event.token !== token) return;
        if (event.type === "ready") {
          descendantPid = event.pid;
          socket.once("close", () => {
            descendantClosed = true;
          });
        }
        if (event.type === "sigterm") sigterms++;
      });
      socket.on("error", () => {});
    });
    let child;
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      child = new ManagedSubagent({
        id: "tree123",
        name: "tree-child",
        task: "SPAWN_DESCENDANT",
        model: "test/model",
        effort: "off",
        contextSummary: "",
        cwd: process.cwd(),
        command: process.execPath,
        args: [mockPath],
        env: { ...process.env, PI_TEST_DESCENDANT_PORT: String(address.port), PI_TEST_DESCENDANT_TOKEN: token },
        classification: "explicit",
      });
      const testOnlyChild =
        /** @type {{ stopTreeMonitor?: () => void, proc: import("node:child_process").ChildProcess }} */ (
          /** @type {unknown} */ (child)
        );
      // Model a delayed/failed lifetime sample deterministically, without load
      // generators or changing production deadlines. The root's exit reparents
      // the descendant before the shutdown snapshot can find it by ancestry.
      if (crashBeforeTreeSample) testOnlyChild.stopTreeMonitor?.();
      await child.start();
      await waitUntil(() => descendantPid > 0, 10_000, "descendant did not install its SIGTERM handler");
      assert.equal(descendantClosed, false);
      process.kill(descendantPid, 0); // Access errors must fail, not imply death.
      assert.equal(await child.waitForIdle(10_000), true);
      const marker = child.snapshot().transcriptTail.match(/descendant:(\d+)/);
      assert.ok(marker);
      assert.equal(Number(marker[1]), descendantPid);
      if (crashBeforeTreeSample) {
        const exited = once(testOnlyChild.proc, "exit");
        assert.equal(testOnlyChild.proc.kill("SIGKILL"), true);
        await exited;
      }
      await child.stop();
      // This socket belongs directly to the descendant, not the root. Its EOF
      // proves execution terminated even if the OS has not reaped a zombie yet;
      // unlike kill(pid, 0), it does not confuse a zombie with a live process.
      await waitUntil(
        () => descendantClosed,
        5_000,
        `live descendant ${descendantPid} retained its connection after stop`,
      );
      // Windows taskkill has no POSIX signal-handler/escalation semantics. On
      // Unix the ready handler ignores TERM, so EOF also proves forced cleanup.
      if (process.platform !== "win32") assert.ok(sigterms > 0, "descendant never handled SIGTERM");
      assert.equal(child.snapshot().state, "stopped");
    } finally {
      try {
        await child?.stop();
      } finally {
        // Even readiness/assertion failures retire every owned fixture: existing
        // connections exit on EOF; late connects fail once the listener closes.
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve(undefined))));
      }
    }
  });
}

test("managed child treats an empty output-limit response as a failure", async (t) => {
  const child = new ManagedSubagent({
    id: "length123",
    name: "length-child",
    task: "EMPTY_LENGTH",
    model: "test/model",
    effort: "low",
    contextSummary: "",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());

  await child.start();
  assert.equal(await child.waitForIdle(2_000), true);
  const snapshot = child.snapshot();
  assert.equal(snapshot.state, "failed");
  assert.equal(snapshot.error, "Child model exhausted its output token limit without producing text.");
});

test("managed child preserves terminal model failures after agent_settled", async (t) => {
  const child = new ManagedSubagent({
    id: "failure123",
    name: "failing-child",
    task: "SLOW_WAIT FAIL_MODEL",
    model: "test/model",
    effort: "low",
    contextSummary: "context",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    classification: "explicit",
  });
  t.after(async () => child.stop());
  await child.start();
  assert.equal(await child.waitForIdle(2_000), true);
  // A model error terminates the child, so it cannot answer a barrier RPC.
  // Deliver the trailing event explicitly to exercise this ordering every time.
  const driver = /** @type {{ handleLine: (line: string) => void }} */ (/** @type {unknown} */ (child));
  driver.handleLine(JSON.stringify({ type: "agent_settled" }));
  const snapshot = child.snapshot();
  assert.equal(snapshot.state, "failed");
  assert.equal(snapshot.error, "mock model failure");
});

test("a kickoff an input handler consumed leaves the child idle and settled", async (t) => {
  const child = owingChild("HANDLED_PROMPT");
  t.after(async () => child.stop());
  assert.equal(await child.start(), false);
  assert.equal(child.snapshot().state, "idle");
  assert.equal(await child.waitForIdle(200), true);
});

for (const action of /** @type {const} */ (["steer", "followUp"])) {
  test(`an idle ${action} an input handler consumed keeps the previous answer`, async (t) => {
    const child = owingChild("plain task");
    t.after(async () => child.stop());
    await child.start();
    assert.equal(await child.waitForIdle(500), true);
    assert.equal(child.snapshot().finalAssistantText, "answer-1");
    assert.equal(await child[action]("HANDLED_PROMPT"), false);
    const snapshot = child.snapshot();
    assert.equal(snapshot.state, "idle");
    assert.equal(snapshot.finalAssistantText, "answer-1");
  });
}

/** @param {string} task */
function owingChild(task) {
  return new ManagedSubagent({
    id: "owing",
    name: "owing-child",
    task,
    model: "test/model",
    effort: "high",
    contextSummary: "",
    contextMode: "none",
    cwd: process.cwd(),
    command: process.execPath,
    args: [mockPath],
    env: { ...process.env },
    lineage: ["owing"],
    classification: "explicit",
  });
}

test("a child owing a delegated result is not settled on its interim reply", async (t) => {
  const child = owingChild("OWE_DESCENDANT_HELD");
  t.after(async () => child.stop());
  await child.start();
  // The mock holds the interim state until released, so this observation cannot race the clear.
  for (let i = 0; i < 200 && child.snapshot().state !== "idle"; i++) await sleep(5);
  let snapshot = child.snapshot();
  assert.equal(snapshot.state, "idle");
  assert.equal(snapshot.activeDescendants, 1);
  assert.deepEqual(snapshot.lineage, ["owing"]);
  assert.equal(await child.waitForIdle(20), false, "interim reply with an owed descendant is not settled");
  const testOnlyChild =
    /** @type {{ request: (command: Record<string, unknown>, timeoutMs: number) => Promise<unknown> }} */ (
      /** @type {unknown} */ (child)
    );
  await testOnlyChild.request({ type: "release_descendant" }, 1_000);

  // The clear arrives before the triggered turn's agent_start; get_state confirmation must bridge that gap.
  assert.equal(await child.waitForIdle(2_000), true);
  snapshot = child.snapshot();
  assert.equal(snapshot.activeDescendants, 0);
  assert.equal(snapshot.finalAssistantText, "real-answer");
});

test("a failed child settles even while it still reports owed descendants", async (t) => {
  const child = owingChild("OWE_DESCENDANT_EXIT");
  t.after(async () => child.stop());
  await child.start();
  assert.equal(await child.waitForIdle(2_000), true);
  assert.equal(child.snapshot().state, "failed");
});

test("a failed descendant confirmation keeps the hold until a reply confirms ordering", async (t) => {
  const child = owingChild("OWE_DESCENDANT_STATE_FAIL");
  t.after(async () => child.stop());
  await child.start();
  assert.equal(await child.waitForIdle(2_000), true);
  assert.equal(child.snapshot().finalAssistantText, "real-answer");
});

test("a get_state reply does not overwrite a settle parsed later in the same chunk", async (t) => {
  const child = owingChild("SETTLE_WITH_STATE");
  t.after(async () => child.stop());
  await child.start();
  await child.refresh();
  const snapshot = child.snapshot();
  assert.equal(snapshot.state, "idle", "the stale isStreaming reply must not restore running");
  assert.equal(snapshot.finalAssistantText, "chunked-answer");
  assert.equal(await child.waitForIdle(200), true);
});
