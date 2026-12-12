import { readFileSync, readdirSync } from "node:fs";
import { ARCHETYPES } from "./archetype.ts";
import type { Archetype } from "./archetype.ts";
import type { RouteRef } from "./types.ts";

/**
 * Band-relative cost weights per archetype, keyed by `provider/modelId:effort`: 1 for the band's cheapest route per
 * task, halving for each doubling of cost. Derived from Artificial Analysis by
 * scripts/fetch-artificial-analysis-costs.mjs.
 */
export type CostWeights = Partial<Record<Archetype, Readonly<Record<string, number>>>>;

export function costWeightKey({ provider, modelId, effort }: RouteRef): string {
  return `${provider}/${modelId}:${effort}`;
}

function isWeight(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1;
}

/** Valid bands and weights of one snapshot; anything else is dropped. */
export function parseCostWeights(snapshot: unknown): CostWeights {
  const bands = (snapshot as { bands?: unknown } | null)?.bands;
  if (typeof bands !== "object" || bands === null) return {};
  const weights: CostWeights = {};
  for (const archetype of ARCHETYPES) {
    const band: unknown = (bands as Record<string, unknown>)[archetype];
    if (typeof band !== "object" || band === null) continue;
    const entries = Object.entries(band).filter(([, weight]) => isWeight(weight));
    if (entries.length > 0) weights[archetype] = Object.fromEntries(entries);
  }
  return weights;
}

const SNAPSHOT = /^\d{4}-\d{2}-\d{2}\.json$/;

/** The newest dated snapshot in `dir`, or no weights when none is readable. */
export function loadCostWeights(dir: URL = new URL("../data/cost-weights/", import.meta.url)): {
  weights: CostWeights;
  snapshot?: string;
} {
  try {
    const latest = readdirSync(dir)
      .filter((file) => SNAPSHOT.test(file))
      .sort()
      .at(-1);
    if (!latest) return { weights: {} };
    return { weights: parseCostWeights(JSON.parse(readFileSync(new URL(latest, dir), "utf8"))), snapshot: latest };
  } catch {
    return { weights: {} };
  }
}
