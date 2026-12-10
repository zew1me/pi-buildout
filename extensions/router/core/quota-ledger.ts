/**
 * Shared quota ledger, two tiers, all plain files.
 *
 * Tier 1: each Pi instance appends its own events to its own journal. One writer per file, so no locks.
 * Tier 2: whichever instance holds the lease folds every journal into one aggregate: usage buckets, cooldown
 * registers, observations, and a watermark per journal. State and watermarks are written together, so any
 * aggregate on disk is self-consistent; a stale overwrite only loses fold progress, which the next fold redoes.
 *
 * An instance's view is the aggregate plus its own events past its journal's watermark. Nothing is ever
 * subtracted: the watermark splits the instance's own events into "already folded" and "not yet".
 *
 * This module is pure; `../quota-store.ts` does the file work.
 */
import { COOLDOWN_CAP_MS, compactUsage, usageBucket } from "./quota.ts";
import type { Cooldown, QuotaState, UsageBucket, UsageEvent } from "./quota.ts";

type CooldownEvent = { t: "cooldown"; at: number; key: string; value: Cooldown | null };
type ObservedEvent = { t: "observed"; at: number; group: string; usedFraction: number };
export type QuotaEvent = UsageEvent | CooldownEvent | ObservedEvent;

/** How far a journal has been folded. A different inode means a new file, folded from its start. */
export type JournalMark = { ino: number; offset: number };

type Hold = { at: number; value: Cooldown };
/**
 * `cleared`: the newest clear. `holds`: the holds set at or after it that no later hold outlasts, newest first.
 * Each is longer than the one before it, so the last is the hold in force. Keeping more than one hold means a
 * clear folded late still removes exactly the holds older than it. `failure` and `probe`: the holds set at or after
 * the clear with the latest `failedAt` and the latest `probeAt`, which the longest hold need not carry: instances that
 * had not seen each other's holds can write a longer hold with an older failure or probe, and meter freshness and the
 * probe interval must still see the newest.
 */
type CooldownRegister = { cleared?: number; holds: Hold[]; failure?: Hold; probe?: Hold };

/**
 * `importedThrough` is the newest record imported. Records near it are tracked by id, so a record with the same
 * timestamp, or one an older process wrote a little late, is still imported once and only once.
 */
type LegacyProgress = { importedThrough: number; recent: Record<string, number> };

/**
 * When an imported cooldown was set is unknown, so it counts as set before anything journaled: any journaled
 * clear removes it, and a journaled hold keeps the longer of the two.
 */
const LEGACY_COOLDOWN_AT = 0;

/** How late an older process may write a record and still have it imported. #126 syncs every 30 s. */
const LEGACY_LOOKBACK_MS = 3_600_000;

export type QuotaAggregate = {
  version: 2;
  generation: number;
  writtenAt: number;
  journals: Record<string, JournalMark>;
  usage: UsageBucket[];
  /** Per key: holds keep the later `until`; a clear removes older holds, so an older hold elsewhere cannot revive it. */
  cooldowns: Record<string, CooldownRegister>;
  observed: Record<string, { usedFraction: number; at: number }>;
  /** Import progress for the single-file ledger that preceded the journals. */
  legacy?: LegacyProgress;
};

/** Largest timestamp a JavaScript Date can hold. */
const MAX_DATE_MS = 8.64e15;

export function emptyAggregate(): QuotaAggregate {
  return { version: 2, generation: 0, writtenAt: 0, journals: {}, usage: [], cooldowns: {}, observed: {} };
}

type Loose = Record<string, unknown>;

function object(value: unknown): Loose | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Loose) : undefined;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
/** A finite timestamp a Date can hold: anything else would poison window maths and newest-wins merges. */
const timestamp = (value: unknown): value is number => finite(value) && Math.abs(value) <= MAX_DATE_MS;

function cooldownValue(value: unknown): Cooldown | undefined {
  const candidate = object(value);
  if (!candidate || !finite(candidate.until) || Math.abs(candidate.until) > MAX_DATE_MS) return undefined;
  if (!finite(candidate.streak)) return undefined;
  return {
    until: candidate.until,
    streak: candidate.streak,
    reason: typeof candidate.reason === "string" ? candidate.reason : "",
    ...(timestamp(candidate.since) ? { since: candidate.since } : {}),
    ...(timestamp(candidate.failedAt) ? { failedAt: candidate.failedAt } : {}),
    ...(timestamp(candidate.probeAt) ? { probeAt: candidate.probeAt } : {}),
    ...(finite(candidate.probes) && candidate.probes >= 0 ? { probes: candidate.probes } : {}),
  };
}

/** Validates one journal line. Anything malformed is skipped by the caller. */
function parseQuotaEvent(value: unknown): QuotaEvent | undefined {
  const event = object(value);
  if (!event || !timestamp(event.at)) return undefined;
  switch (event.t) {
    case "usage":
      if (
        typeof event.id !== "string" ||
        typeof event.group !== "string" ||
        typeof event.key !== "string" ||
        !finite(event.units) ||
        !finite(event.tokens)
      ) {
        return undefined;
      }
      return {
        t: "usage",
        id: event.id,
        at: event.at,
        group: event.group,
        key: event.key,
        units: event.units,
        tokens: event.tokens,
      };
    case "cooldown": {
      if (typeof event.key !== "string") return undefined;
      if (event.value === null) return { t: "cooldown", at: event.at, key: event.key, value: null };
      const cooldown = cooldownValue(event.value);
      return cooldown ? { t: "cooldown", at: event.at, key: event.key, value: cooldown } : undefined;
    }
    case "observed":
      if (typeof event.group !== "string" || !finite(event.usedFraction)) return undefined;
      return { t: "observed", at: event.at, group: event.group, usedFraction: event.usedFraction };
    default:
      return undefined;
  }
}

function isBucket(value: unknown): value is UsageBucket {
  const bucket = object(value);
  return (
    !!bucket &&
    typeof bucket.group === "string" &&
    typeof bucket.key === "string" &&
    finite(bucket.start) &&
    finite(bucket.span) &&
    bucket.span > 0 &&
    finite(bucket.units) &&
    finite(bucket.tokens) &&
    finite(bucket.count)
  );
}

function normalizeJournals(value: unknown): Record<string, JournalMark> {
  const journals: Record<string, JournalMark> = {};
  for (const [name, mark] of Object.entries(object(value) ?? {})) {
    const entry = object(mark);
    if (entry && finite(entry.ino) && finite(entry.offset) && entry.offset >= 0) {
      journals[name] = { ino: entry.ino, offset: entry.offset };
    }
  }
  return journals;
}

/** A stored register as the events that rebuild it. Earlier builds of this ledger stored one `{ at, value }`. */
function registerEvents(key: string, entry: Loose): CooldownEvent[] {
  const events: CooldownEvent[] = [];
  const add = (at: unknown, value: unknown): void => {
    const cooldown = value === null ? null : cooldownValue(value);
    if (timestamp(at) && cooldown !== undefined) events.push({ t: "cooldown", at, key, value: cooldown });
  };
  if ("value" in entry) add(entry.at, entry.value);
  if (entry.cleared !== undefined) add(entry.cleared, null);
  const stored: unknown[] = Array.isArray(entry.holds) ? [...(entry.holds as unknown[])] : [];
  if (entry.failure !== undefined) stored.push(entry.failure);
  if (entry.probe !== undefined) stored.push(entry.probe);
  for (const hold of stored) {
    const candidate = object(hold);
    if (candidate?.value) add(candidate.at, candidate.value);
  }
  return events;
}

function normalizeRegisters(value: unknown): Record<string, CooldownRegister> {
  const cooldowns: Record<string, CooldownRegister> = {};
  for (const [key, register] of Object.entries(object(value) ?? {})) {
    const entry = object(register);
    const merged = entry && registerEvents(key, entry).reduce<CooldownRegister | undefined>(mergeCooldown, undefined);
    if (merged) cooldowns[key] = merged;
  }
  return cooldowns;
}

function normalizeObserved(value: unknown): QuotaAggregate["observed"] {
  const observed: QuotaAggregate["observed"] = {};
  for (const [group, observation] of Object.entries(object(value) ?? {})) {
    const entry = object(observation);
    if (entry && finite(entry.usedFraction) && timestamp(entry.at)) {
      observed[group] = { usedFraction: entry.usedFraction, at: entry.at };
    }
  }
  return observed;
}

/** A corrupt or foreign aggregate reads as empty: every journal is then folded again from its start. */
export function normalizeAggregate(value: unknown): QuotaAggregate {
  const candidate = object(value);
  if (candidate?.version !== 2) return emptyAggregate();
  const legacy = object(candidate.legacy);
  return {
    version: 2,
    generation: finite(candidate.generation) ? candidate.generation : 0,
    writtenAt: finite(candidate.writtenAt) ? candidate.writtenAt : 0,
    journals: normalizeJournals(candidate.journals),
    usage: Array.isArray(candidate.usage) ? candidate.usage.filter(isBucket) : [],
    cooldowns: normalizeRegisters(candidate.cooldowns),
    observed: normalizeObserved(candidate.observed),
    ...(legacy && finite(legacy.importedThrough)
      ? {
          legacy: {
            importedThrough: legacy.importedThrough,
            recent: Object.fromEntries(
              Object.entries(object(legacy.recent) ?? {}).filter((entry): entry is [string, number] =>
                finite(entry[1]),
              ),
            ),
          },
        }
      : {}),
  };
}

type Folded = Pick<QuotaAggregate, "usage" | "cooldowns" | "observed">;

/**
 * Longer `until` first; equal holds are ordered by streak, reason, then the later probe, so every fold picks the
 * same one.
 */
function outlasts(a: Cooldown, b: Cooldown): boolean {
  if (a.until !== b.until) return a.until > b.until;
  if (a.streak !== b.streak) return a.streak > b.streak;
  if (a.reason !== b.reason) return a.reason > b.reason;
  if ((a.probeAt ?? -Infinity) !== (b.probeAt ?? -Infinity)) return (a.probeAt ?? -Infinity) > (b.probeAt ?? -Infinity);
  if ((a.probes ?? 0) !== (b.probes ?? 0)) return (a.probes ?? 0) > (b.probes ?? 0);
  if ((a.failedAt ?? -Infinity) !== (b.failedAt ?? -Infinity))
    return (a.failedAt ?? -Infinity) > (b.failedAt ?? -Infinity);
  return (a.since ?? -Infinity) > (b.since ?? -Infinity);
}

/**
 * Two holds keep the later `until`, whichever was written last: an instance that had not yet seen a week-long
 * hold must not replace it with its own one-minute backoff. A clear removes every hold older than it, and a hold
 * older than the newest clear is ignored. Ties go to the hold. The register keeps every hold a later clear could
 * still leave in force, so the result never depends on the order or batching of the events folded.
 */
function mergeCooldown(current: CooldownRegister | undefined, event: CooldownEvent): CooldownRegister {
  const cleared =
    event.value === null ? Math.max(current?.cleared ?? -Infinity, event.at) : (current?.cleared ?? -Infinity);
  const candidates = [...(current?.holds ?? [])];
  if (event.value) candidates.push({ at: event.at, value: event.value });
  // Newest first, then longest: a hold survives only if it outlasts every newer hold kept.
  candidates.sort((a, b) => b.at - a.at || (outlasts(a.value, b.value) ? -1 : outlasts(b.value, a.value) ? 1 : 0));
  const holds: Hold[] = [];
  for (const hold of candidates) {
    if (hold.at < cleared) break;
    const longest = holds.at(-1);
    if (!longest || outlasts(hold.value, longest.value)) holds.push(hold);
  }
  const since = (hold: Hold | undefined): hold is Hold => hold !== undefined && hold.at >= cleared;
  const incoming = event.value ? { at: event.at, value: event.value } : undefined;
  const failure = latestBy([current?.failure, incoming].filter(since), (value) => value.failedAt);
  const probe = latestBy([current?.probe, incoming].filter(since), (value) => value.probeAt);
  return {
    ...(Number.isFinite(cleared) ? { cleared } : {}),
    holds,
    ...(failure ? { failure } : {}),
    ...(probe ? { probe } : {}),
  };
}

/** The hold with the latest `field`; ties go to the newer, then the one that outlasts, so every fold agrees. */
function latestBy(holds: readonly Hold[], field: (value: Cooldown) => number | undefined): Hold | undefined {
  let latest: Hold | undefined;
  for (const hold of holds) {
    const time = field(hold.value);
    if (time === undefined) continue;
    const best = latest ? (field(latest.value) ?? -Infinity) : -Infinity;
    const newer = latest && (hold.at > latest.at || (hold.at === latest.at && outlasts(hold.value, latest.value)));
    if (!latest || time > best || (time === best && newer)) latest = hold;
  }
  return latest;
}

/**
 * The hold in force, if any, carrying the latest failure of any hold since the last clear, and the latest probe made
 * since the hold in force began.
 */
function heldCooldown(register: CooldownRegister): Cooldown | undefined {
  let held = register.holds.at(-1)?.value;
  if (!held) return undefined;
  const failedAt = register.failure?.value.failedAt;
  if (failedAt !== undefined && failedAt > (held.failedAt ?? -Infinity)) held = { ...held, failedAt };
  const probe = register.probe?.value;
  // A hold that expired leaves its probe behind; only a probe within the hold in force (since it began) carries over.
  const current = probe?.probeAt !== undefined && probe.probeAt >= (held.since ?? -Infinity);
  if (current && probe.probeAt !== undefined && probe.probeAt > (held.probeAt ?? -Infinity)) {
    held = { ...held, probeAt: probe.probeAt, probes: Math.max(held.probes ?? 0, probe.probes ?? 0) };
  }
  return held;
}

function applyRegister(state: Folded, event: CooldownEvent | ObservedEvent): Folded {
  if (event.t === "cooldown") {
    return {
      ...state,
      cooldowns: { ...state.cooldowns, [event.key]: mergeCooldown(state.cooldowns[event.key], event) },
    };
  }
  const current = state.observed[event.group];
  const usedFraction = Math.min(1, Math.max(0, event.usedFraction));
  // Newest wins; a tie keeps the higher fraction, so fold order never matters.
  if (current && (current.at > event.at || (current.at === event.at && current.usedFraction >= usedFraction))) {
    return state;
  }
  return { ...state, observed: { ...state.observed, [event.group]: { usedFraction, at: event.at } } };
}

/**
 * Folds events into usage buckets, cooldown registers and observations. Usage adds up, and registers merge
 * commutatively, so the order of journals does not matter.
 */
export function applyQuotaEvents<T extends Folded>(state: T, events: readonly QuotaEvent[], now: number): T {
  let folded: Folded = state;
  const buckets: UsageBucket[] = [];
  for (const event of events) {
    if (event.t === "usage") buckets.push(usageBucket(event, now));
    else folded = applyRegister(folded, event);
  }
  if (buckets.length) folded = { ...folded, usage: compactUsage([...folded.usage, ...buckets], now) };
  return { ...state, ...folded };
}

/** Drops usage past the longest window, and cooldown registers whose holds ended over a week ago. */
export function pruneAggregate(aggregate: QuotaAggregate, now: number): QuotaAggregate {
  const horizon = now - COOLDOWN_CAP_MS;
  return {
    ...aggregate,
    usage: compactUsage(aggregate.usage, now),
    cooldowns: Object.fromEntries(
      Object.entries(aggregate.cooldowns).flatMap(([key, register]) => {
        const holds = register.holds.filter((hold) => hold.value.until >= horizon);
        if (!holds.length && (register.cleared ?? -Infinity) < horizon) return [];
        const { failure, probe, ...rest } = register;
        const live = (hold: Hold | undefined): hold is Hold => hold !== undefined && hold.value.until >= horizon;
        return [[key, { ...rest, holds, ...(live(failure) ? { failure } : {}), ...(live(probe) ? { probe } : {}) }]];
      }),
    ),
  };
}

/** What routing reads: the aggregate plus this instance's own events it has not folded yet. */
export function quotaView(aggregate: QuotaAggregate, unfolded: readonly QuotaEvent[], now: number): QuotaState {
  const folded = applyQuotaEvents(aggregate, unfolded, now);
  const cooldowns: Record<string, Cooldown> = {};
  for (const [key, register] of Object.entries(folded.cooldowns)) {
    const held = heldCooldown(register);
    if (held) cooldowns[key] = held;
  }
  return { version: 2, usage: compactUsage(folded.usage, now), cooldowns, observed: { ...folded.observed } };
}

const sameCooldown = (a: Cooldown | undefined, b: Cooldown | undefined): boolean =>
  a?.until === b?.until &&
  a?.streak === b?.streak &&
  a?.reason === b?.reason &&
  a?.since === b?.since &&
  a?.failedAt === b?.failedAt &&
  a?.probeAt === b?.probeAt &&
  a?.probes === b?.probes;

/**
 * Cooldown and observation events for one local mutation. Diff only around a mutation, never across a
 * refresh, or state read from the aggregate would be journaled again as this instance's own.
 */
export function quotaDiffEvents(previous: QuotaState, next: QuotaState, at: number): QuotaEvent[] {
  const events: QuotaEvent[] = [];
  for (const key of new Set([...Object.keys(previous.cooldowns), ...Object.keys(next.cooldowns)])) {
    const before = previous.cooldowns[key];
    const after = next.cooldowns[key];
    if (!sameCooldown(before, after)) events.push({ t: "cooldown", at, key, value: after ?? null });
  }
  for (const [group, value] of Object.entries(next.observed)) {
    const before = previous.observed[group];
    if (before?.at !== value.at || before.usedFraction !== value.usedFraction) {
      events.push({ t: "observed", at: value.at, group, usedFraction: value.usedFraction });
    }
  }
  return events;
}

/**
 * Parses journal bytes read from `offset`. Only complete lines count: `end` is the offset just past the last
 * newline, found in the raw bytes so a torn multibyte character can never shift it. A line still being written
 * is read again next time. Malformed lines are skipped.
 */
export function parseJournal(bytes: Uint8Array, offset: number): { events: QuotaEvent[]; end: number } {
  const last = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).lastIndexOf(0x0a);
  if (last < 0) return { events: [], end: offset };
  const complete = Buffer.from(bytes.buffer, bytes.byteOffset, last + 1).toString("utf8");
  const events: QuotaEvent[] = [];
  for (const line of complete.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = parseQuotaEvent(JSON.parse(line));
      if (event) events.push(event);
    } catch {
      // A torn line: the writer starts its next append on a fresh line, so only this one is lost.
    }
  }
  return { events, end: offset + last + 1 };
}

/** Records written before ids existed get the same content-derived id #126 gave them. */
function legacyRecords(records: readonly unknown[]): UsageEvent[] {
  const seen = new Map<string, number>();
  const events: UsageEvent[] = [];
  for (const value of records) {
    const record = object(value);
    if (!record || !timestamp(record.at) || typeof record.group !== "string" || typeof record.key !== "string") {
      continue;
    }
    if (!finite(record.units) || !finite(record.tokens)) continue;
    let id = typeof record.id === "string" && record.id ? record.id : undefined;
    if (!id) {
      const content = `${String(record.at)}:${record.key}:${String(record.tokens)}`;
      const ordinal = seen.get(content) ?? 0;
      seen.set(content, ordinal + 1);
      id = `${content}:${String(ordinal)}`;
    }
    events.push({
      t: "usage",
      id,
      at: record.at,
      group: record.group,
      key: record.key,
      units: record.units,
      tokens: record.tokens,
    });
  }
  return events;
}

/** Ids of imported records within the lookback of the newest, old and new. */
function recentLegacyIds(
  previous: Readonly<Record<string, number>>,
  events: readonly QuotaEvent[],
  importedThrough: number,
): Record<string, number> {
  const floor = importedThrough - LEGACY_LOOKBACK_MS;
  const recent: Record<string, number> = {};
  for (const [id, recordAt] of Object.entries(previous)) if (recordAt > floor) recent[id] = recordAt;
  for (const event of events) if (event.t === "usage" && event.at > floor) recent[event.id] = event.at;
  return recent;
}

/**
 * Events from the single-file ledger (`quota.json`, version 1) that predates the journals: records not imported
 * before, its observations, and, on the first import only, its cooldowns. `at` stands in for the newest record
 * when there is none.
 */
export function legacyQuotaEvents(
  value: unknown,
  progress: LegacyProgress | undefined,
  at: number,
): { events: QuotaEvent[]; progress: LegacyProgress } | undefined {
  const legacy = object(value);
  if (legacy?.version !== 1 || !Array.isArray(legacy.records)) return undefined;
  const floor = progress ? progress.importedThrough - LEGACY_LOOKBACK_MS : -Infinity;
  const events: QuotaEvent[] = legacyRecords(legacy.records).filter(
    (record) => record.at > floor && !(progress && record.id in progress.recent),
  );
  // Reduced rather than spread: a month of records can exceed the argument limit.
  const newest = events.reduce((max, event) => Math.max(max, event.at), progress?.importedThrough ?? -Infinity);
  const importedThrough = Number.isFinite(newest) ? newest : at;
  const recent = recentLegacyIds(progress?.recent ?? {}, events, importedThrough);
  if (!progress) {
    for (const [key, cooldown] of Object.entries(object(legacy.cooldowns) ?? {})) {
      const value = cooldownValue(cooldown);
      if (value) events.push({ t: "cooldown", at: LEGACY_COOLDOWN_AT, key, value });
    }
  }
  // Observations keep their own time, so their freshness window still applies; newest wins on every import.
  for (const [group, observed] of Object.entries(normalizeObserved(legacy.observed))) {
    events.push({ t: "observed", at: observed.at, group, usedFraction: observed.usedFraction });
  }
  return { events, progress: { importedThrough, recent } };
}
