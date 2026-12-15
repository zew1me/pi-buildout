import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyQuotaEvents,
  emptyAggregate,
  legacyQuotaEvents,
  normalizeAggregate,
  parseJournal,
  pruneAggregate,
  quotaDiffEvents,
  quotaView,
} from "./quota-ledger.ts";
import { applyCooldown, COOLDOWN_CAP_MS, emptyQuotaState } from "./quota.ts";

const NOW = 10 * 86_400_000;
/** @param {string} id @param {number} [at] @returns {import("./quota-ledger.ts").QuotaEvent} */
const usage = (id, at = NOW) => ({ t: "usage", id, at, group: "g", key: "p/m", units: 1, tokens: 5 });
/** @param {string} key @param {number} at @param {number | null} until @returns {import("./quota-ledger.ts").QuotaEvent} */
const cooldown = (key, at, until) => ({
  t: "cooldown",
  at,
  key,
  value: until === null ? null : { until, streak: 1, reason: "quota" },
});

/** The hold in force for `key`, as routing sees it. @param {any} aggregate @param {string} key */
const held = (aggregate, key) => quotaView(aggregate, [], NOW).cooldowns[key];

/** @template T @param {T[]} items @returns {T[][]} */
const permutations = (items) =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, i) =>
        permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
      );

describe("quota ledger fold", () => {
  it("does not escalate when another writer reports the same burst after a fold", () => {
    const key = "group:g";
    const before = emptyQuotaState();
    const a = applyCooldown(before, key, { now: NOW, reason: "quota" });
    const first = quotaDiffEvents(before, a, NOW);
    const folded = applyQuotaEvents(emptyAggregate(), first, NOW);
    const b = quotaView(folded, [], NOW + 1_000);
    const reported = applyCooldown(b, key, { now: NOW + 1_000, reason: "quota" });
    const second = quotaDiffEvents(b, reported, NOW + 1_000);
    for (const order of permutations([...first, ...second])) {
      const result = held(applyQuotaEvents(emptyAggregate(), order, NOW + 1_000), key);
      assert.equal(result?.streak, 0);
      assert.equal(result?.until, NOW + 60_000);
      assert.equal(result?.failedAt, NOW + 1_000);
    }
  });

  it("keeps a hold's start and probe marker through a journal round trip", () => {
    const value = { until: NOW + 5, streak: 1, reason: "quota", since: NOW - 9, probeAt: NOW - 1, probes: 2 };
    const line = new TextEncoder().encode(`${JSON.stringify({ t: "cooldown", at: NOW, key: "group:g", value })}\n`);
    const folded = applyQuotaEvents(emptyAggregate(), parseJournal(line, 0).events, NOW);
    assert.deepEqual(held(normalizeAggregate(JSON.parse(JSON.stringify(folded))), "group:g"), value);
  });

  it("journals a probe marker, and the newer marker is the hold in force", () => {
    const before = { until: NOW + 5, streak: 1, reason: "quota", since: NOW - 9 };
    const after = { ...before, probeAt: NOW, probes: 1 };
    const events = quotaDiffEvents(
      { ...emptyQuotaState(), cooldowns: { k: before } },
      { ...emptyQuotaState(), cooldowns: { k: after } },
      NOW,
    );
    assert.equal(events.length, 1);
    /** @type {import("./quota-ledger.ts").QuotaEvent} */
    const old = { t: "cooldown", at: NOW - 9, key: "k", value: before };
    for (const order of permutations([old, ...events])) {
      assert.deepEqual(held(applyQuotaEvents(emptyAggregate(), order, NOW), "k"), after);
    }
  });

  it("keeps the latest failure time when a longer hold from another instance wins", () => {
    // One instance re-held the group after a failed probe; another, not yet aware, extended it from a meter reading.
    const failed = { until: NOW + 72, streak: 3, reason: "quota", since: NOW - 50, failedAt: NOW - 5 };
    const extended = { until: NOW + 100, streak: 2, reason: "quota", since: NOW - 50, failedAt: NOW - 40 };
    /** @type {import("./quota-ledger.ts").QuotaEvent[]} */
    const events = [
      { t: "cooldown", at: NOW - 5, key: "k", value: failed },
      { t: "cooldown", at: NOW - 3, key: "k", value: extended },
    ];
    for (const order of permutations(events)) {
      const aggregate = applyQuotaEvents(emptyAggregate(), order, NOW);
      assert.deepEqual(held(aggregate, "k"), { ...extended, failedAt: NOW - 5 });
      // It survives writing and reloading the aggregate.
      assert.equal(held(normalizeAggregate(JSON.parse(JSON.stringify(aggregate))), "k")?.failedAt, NOW - 5);
    }
    // A clear forgets failures older than it.
    const cleared = applyQuotaEvents(emptyAggregate(), [...events, cooldown("k", NOW - 1, null)], NOW);
    const after = applyQuotaEvents(
      cleared,
      [{ t: "cooldown", at: NOW, key: "k", value: { ...extended, failedAt: NOW - 1 } }],
      NOW,
    );
    assert.equal(held(after, "k")?.failedAt, NOW - 1);
  });

  it("keeps the latest probe when a longer hold from another instance wins", () => {
    // One instance's probe failed and it re-held the group; another, not yet aware, extended it from a meter reading.
    const probed = {
      until: NOW + 72,
      streak: 3,
      reason: "quota",
      since: NOW - 50,
      failedAt: NOW - 5,
      probeAt: NOW - 6,
      probes: 1,
    };
    const extended = { until: NOW + 100, streak: 2, reason: "quota", since: NOW - 50, failedAt: NOW - 40 };
    /** @type {import("./quota-ledger.ts").QuotaEvent[]} */
    const events = [
      { t: "cooldown", at: NOW - 5, key: "k", value: probed },
      { t: "cooldown", at: NOW - 3, key: "k", value: extended },
    ];
    const expected = { ...extended, failedAt: NOW - 5, probeAt: NOW - 6, probes: 1 };
    for (const order of permutations(events)) {
      const aggregate = applyQuotaEvents(emptyAggregate(), order, NOW);
      assert.deepEqual(held(aggregate, "k"), expected);
      assert.deepEqual(held(normalizeAggregate(JSON.parse(JSON.stringify(aggregate))), "k"), expected);
    }
    // A clear forgets the probe history older than it.
    const cleared = applyQuotaEvents(emptyAggregate(), [...events, cooldown("k", NOW - 1, null)], NOW);
    const after = applyQuotaEvents(cleared, [{ t: "cooldown", at: NOW, key: "k", value: extended }], NOW);
    assert.equal(held(after, "k")?.probeAt, undefined);
  });

  it("does not carry a probe over from a hold that expired into a new one", () => {
    const old = {
      until: NOW - 20,
      streak: 3,
      reason: "quota",
      since: NOW - 90,
      failedAt: NOW - 60,
      probeAt: NOW - 60,
      probes: 1,
    };
    const fresh = { until: NOW + 30, streak: 4, reason: "quota", since: NOW - 10, failedAt: NOW - 10 };
    /** @type {import("./quota-ledger.ts").QuotaEvent[]} */
    const events = [
      { t: "cooldown", at: NOW - 60, key: "k", value: old },
      { t: "cooldown", at: NOW - 10, key: "k", value: fresh },
    ];
    for (const order of permutations(events)) {
      const aggregate = applyQuotaEvents(emptyAggregate(), order, NOW);
      assert.deepEqual(held(normalizeAggregate(JSON.parse(JSON.stringify(aggregate))), "k"), fresh);
    }
  });

  it("shortens a hold when a clear precedes the shorter hold", () => {
    const events = [cooldown("k", NOW - 9, NOW + 1_000), cooldown("k", NOW, null), cooldown("k", NOW + 1, NOW + 10)];
    for (const order of permutations(events)) {
      assert.equal(held(applyQuotaEvents(emptyAggregate(), order, NOW), "k")?.until, NOW + 10);
    }
    // Without the clear, the longer hold stays in force.
    const unclear = [cooldown("k", NOW - 9, NOW + 1_000), cooldown("k", NOW + 1, NOW + 10)];
    assert.equal(held(applyQuotaEvents(emptyAggregate(), unclear, NOW), "k")?.until, NOW + 1_000);
  });

  it("adds usage from every journal, whatever the order", () => {
    const a = applyQuotaEvents(applyQuotaEvents(emptyAggregate(), [usage("1")], NOW), [usage("2"), usage("3")], NOW);
    const b = applyQuotaEvents(applyQuotaEvents(emptyAggregate(), [usage("2"), usage("3")], NOW), [usage("1")], NOW);
    assert.deepEqual(a.usage, b.usage);
    assert.equal(a.usage[0]?.count, 3);
  });

  it("lets a newer clear remove a hold, but not an older set revive it", () => {
    const folded = applyQuotaEvents(emptyAggregate(), [cooldown("b", 1, NOW + 1), cooldown("b", 3, null)], NOW);
    assert.equal(held(folded, "b"), undefined);
    const late = applyQuotaEvents(folded, [cooldown("b", 2, NOW + 50)], NOW);
    assert.equal(held(late, "b"), undefined);
    const renewed = applyQuotaEvents(folded, [cooldown("b", 4, NOW + 50)], NOW);
    assert.equal(held(renewed, "b")?.until, NOW + 50);
  });

  it("keeps the longer of two holds, whichever was written last", () => {
    const week = cooldown("g", 1, NOW + COOLDOWN_CAP_MS);
    const minute = cooldown("g", 2, NOW + 60_000);
    for (const order of [
      [week, minute],
      [minute, week],
    ]) {
      const folded = applyQuotaEvents(emptyAggregate(), order, NOW);
      assert.equal(held(folded, "g")?.until, NOW + COOLDOWN_CAP_MS);
    }
  });

  it("lets a clear between two holds remove only the older one, in any order and across folds", () => {
    const long = cooldown("k", 1, NOW + COOLDOWN_CAP_MS);
    const clear = cooldown("k", 2, null);
    const short = cooldown("k", 3, NOW + 60_000);
    for (const order of permutations([long, clear, short])) {
      for (let split = 0; split <= order.length; split++) {
        // Each fold is written out and read back, as a later fold would see it.
        const first = normalizeAggregate(
          JSON.parse(JSON.stringify(applyQuotaEvents(emptyAggregate(), order.slice(0, split), NOW))),
        );
        const folded = applyQuotaEvents(first, order.slice(split), NOW);
        assert.equal(
          held(folded, "k")?.until,
          NOW + 60_000,
          `order ${order.map((e) => e.at).join(",")} split ${split}`,
        );
        // The same events still unfolded in an instance's view give the same answer.
        assert.equal(quotaView(first, order.slice(split), NOW).cooldowns.k?.until, NOW + 60_000);
      }
    }
  });

  it("reads a register written by an earlier build of the ledger", () => {
    const aggregate = normalizeAggregate({
      ...emptyAggregate(),
      cooldowns: { h: { at: 4, value: { until: NOW + 5, streak: 1, reason: "quota" } }, c: { at: 4, value: null } },
    });
    assert.equal(held(aggregate, "h")?.until, NOW + 5);
    assert.equal(held(applyQuotaEvents(aggregate, [cooldown("c", 3, NOW + 5)], NOW), "c"), undefined);
  });

  it("resolves equal timestamps the same way in any order", () => {
    const hold = cooldown("k", 5, NOW + 9);
    const clear = cooldown("k", 5, null);
    /** @type {import("./quota-ledger.ts").QuotaEvent} */
    const low = { t: "observed", at: 5, group: "g", usedFraction: 0.2 };
    /** @type {import("./quota-ledger.ts").QuotaEvent} */
    const high = { t: "observed", at: 5, group: "g", usedFraction: 0.7 };
    const a = applyQuotaEvents(emptyAggregate(), [hold, clear, low, high], NOW);
    const b = applyQuotaEvents(emptyAggregate(), [clear, hold, high, low], NOW);
    assert.deepEqual(a.cooldowns, b.cooldowns);
    assert.equal(held(a, "k")?.until, NOW + 9);
    assert.deepEqual(a.observed, b.observed);
    assert.equal(a.observed.g?.usedFraction, 0.7);
  });

  it("keeps the newest observation per group", () => {
    const folded = applyQuotaEvents(
      emptyAggregate(),
      [
        { t: "observed", at: 5, group: "g", usedFraction: 0.5 },
        { t: "observed", at: 2, group: "g", usedFraction: 0.2 },
      ],
      NOW,
    );
    assert.deepEqual(folded.observed, { g: { usedFraction: 0.5, at: 5 } });
  });

  it("prunes cleared and long-expired cooldowns after the cap", () => {
    const later = NOW + COOLDOWN_CAP_MS + 10;
    const folded = applyQuotaEvents(
      emptyAggregate(),
      [cooldown("cleared", NOW, null), cooldown("expired", NOW, NOW + 1), cooldown("held", NOW, later)],
      NOW,
    );
    assert.deepEqual(Object.keys(pruneAggregate(folded, later).cooldowns), ["held"]);
  });
});

describe("quota ledger view", () => {
  it("adds this instance's unfolded events on top of the aggregate, without subtracting anything", () => {
    const aggregate = applyQuotaEvents(emptyAggregate(), [usage("folded"), cooldown("x", 1, NOW + 5)], NOW);
    const view = quotaView(aggregate, [usage("pending"), cooldown("x", 2, null)], NOW);
    assert.equal(view.usage[0]?.count, 2);
    assert.deepEqual(view.cooldowns, {});
    // The aggregate itself is untouched.
    assert.equal(aggregate.usage[0]?.count, 1);
  });

  it("journals only what a local mutation changed", () => {
    const before = {
      ...emptyQuotaState(),
      cooldowns: { a: { until: 1, streak: 0, reason: "x" }, b: { until: 1, streak: 0, reason: "x" } },
    };
    const after = {
      ...before,
      cooldowns: { a: { until: 1, streak: 0, reason: "x" }, c: { until: 9, streak: 1, reason: "y" } },
      observed: { g: { usedFraction: 0.4, at: 7 } },
    };
    assert.deepEqual(quotaDiffEvents(before, after, 3), [
      { t: "cooldown", at: 3, key: "b", value: null },
      { t: "cooldown", at: 3, key: "c", value: { until: 9, streak: 1, reason: "y" } },
      { t: "observed", at: 7, group: "g", usedFraction: 0.4 },
    ]);
    assert.deepEqual(quotaDiffEvents(after, after, 4), []);
  });
});

/** @param {string} id */
const line = (id) => JSON.stringify(usage(id));

describe("quota journal parsing", () => {
  it("reads complete lines only and skips a torn one", () => {
    const text = `${line("1")}\n{"t":"usa\n${line("2")}\n${line("3").slice(0, 10)}`;
    const parsed = parseJournal(Buffer.from(text), 100);
    assert.deepEqual(
      parsed.events.map((e) => (e.t === "usage" ? e.id : "")),
      ["1", "2"],
    );
    assert.equal(parsed.end, 100 + Buffer.byteLength(text) - 10);
    assert.deepEqual(parseJournal(Buffer.from("partial"), 7), { events: [], end: 7 });
  });

  it("measures offsets in raw bytes, even across a torn multibyte character", () => {
    const text = `${JSON.stringify({ ...usage("é"), key: "p/ü" })}\n`;
    assert.equal(parseJournal(Buffer.from(text), 0).end, Buffer.byteLength(text));
    // A write torn inside "é" (0xc3 0xa9) leaves one byte; decoding it would yield a 3-byte U+FFFD.
    const torn = Buffer.concat([Buffer.from('{"k":"'), Buffer.from([0xc3]), Buffer.from(`\n${line("2")}\n`)]);
    const parsed = parseJournal(torn, 5);
    assert.equal(parsed.end, 5 + torn.length);
    assert.deepEqual(
      parsed.events.map((e) => (e.t === "usage" ? e.id : "")),
      ["2"],
    );
  });

  it("drops observations and events whose timestamps a Date cannot hold", () => {
    const bad = { t: "observed", at: 1e20, group: "g", usedFraction: 0.5 };
    assert.deepEqual(parseJournal(Buffer.from(`${JSON.stringify(bad)}\n`), 0).events, []);
    const aggregate = normalizeAggregate({
      version: 2,
      observed: { ok: { usedFraction: 0.5, at: 1 }, bad: { usedFraction: 0.5, at: -1e20 } },
    });
    assert.deepEqual(Object.keys(aggregate.observed), ["ok"]);
  });

  it("drops malformed events and aggregates", () => {
    assert.deepEqual(parseJournal(Buffer.from('{"t":"usage","at":1}\n{"t":"nope","at":1}\n[]\n'), 0).events, []);
    assert.deepEqual(normalizeAggregate("nope"), emptyAggregate());
    assert.deepEqual(normalizeAggregate({ version: 1, records: [] }), emptyAggregate());
    const aggregate = normalizeAggregate({
      version: 2,
      generation: 4,
      journals: { a: { ino: 1, offset: 10 }, b: { ino: "x", offset: 1 } },
      usage: [{ group: "g" }],
      cooldowns: { ok: { at: 1, value: null }, bad: { at: 1, value: { until: 1e20, streak: 0 } } },
    });
    assert.deepEqual(aggregate.journals, { a: { ino: 1, offset: 10 } });
    assert.deepEqual(aggregate.usage, []);
    assert.deepEqual(Object.keys(aggregate.cooldowns), ["ok"]);
    assert.equal(aggregate.generation, 4);
  });
});

/** @param {string} id @param {number} recordAt */
const record = (id, recordAt) => ({ id, at: recordAt, group: "g", key: "k", units: 1, tokens: 1 });

describe("legacy ledger import", () => {
  const legacy = {
    version: 1,
    records: [
      { id: "a", at: 1, group: "g", key: "k", units: 1, tokens: 2 },
      { at: 5, group: "g", key: "k", units: 1, tokens: 2 },
      { at: "bad" },
    ],
    cooldowns: { "group:g": { until: 99, streak: 2, reason: "quota" }, bad: null },
  };

  it("imports records and cooldowns once, then only records not seen before", () => {
    const first = legacyQuotaEvents(legacy, undefined, 50);
    assert.equal(first?.progress.importedThrough, 5);
    assert.deepEqual(
      first?.events.map((e) => e.t),
      ["usage", "usage", "cooldown"],
    );
    const again = legacyQuotaEvents(
      { ...legacy, records: [...legacy.records, { at: 9, group: "g", key: "k", units: 1, tokens: 1 }] },
      first?.progress,
      60,
    );
    assert.deepEqual(
      again?.events.map((e) => e.at),
      [9],
    );
    assert.equal(legacyQuotaEvents({ version: 2 }, undefined, 0), undefined);
  });

  it("lets a journaled clear outrank an imported cooldown, whenever the import runs", () => {
    const journaled = applyQuotaEvents(
      emptyAggregate(),
      [cooldown("group:g", 100, NOW + 5), cooldown("group:g", 200, null)],
      NOW,
    );
    const imported = legacyQuotaEvents(legacy, undefined, NOW);
    assert.ok(imported);
    assert.equal(held(applyQuotaEvents(journaled, imported.events, NOW), "group:g"), undefined);
    // With nothing journaled for the key, the imported hold still applies.
    assert.equal(held(applyQuotaEvents(emptyAggregate(), imported.events, NOW), "group:g")?.until, 99);
  });

  it("imports observations with their own timestamps, even with no records", () => {
    const result = legacyQuotaEvents(
      { version: 1, records: [], observed: { g: { usedFraction: 0.6, at: 42 }, bad: { usedFraction: "x", at: 1 } } },
      undefined,
      99,
    );
    assert.deepEqual(
      result?.events.filter((e) => e.t === "observed"),
      [{ t: "observed", at: 42, group: "g", usedFraction: 0.6 }],
    );
  });

  it("imports a record sharing the newest timestamp, or written a little late, exactly once", () => {
    const at = 10 * 3_600_000;
    const first = legacyQuotaEvents({ version: 1, records: [record("a", at)] }, undefined, at);
    const later = legacyQuotaEvents(
      { version: 1, records: [record("a", at), record("b", at), record("late", at - 60_000)] },
      first?.progress,
      at,
    );
    assert.deepEqual(
      later?.events.map((e) => (e.t === "usage" ? e.id : "")),
      ["b", "late"],
    );
    const third = legacyQuotaEvents(
      { version: 1, records: [record("a", at), record("b", at), record("late", at - 60_000)] },
      later?.progress,
      at,
    );
    assert.deepEqual(third?.events, []);
  });
});
