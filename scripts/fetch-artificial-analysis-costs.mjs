#!/usr/bin/env node
/**
 * Fetches Artificial Analysis "cost to run the Intelligence Index" per task for the router's built-in routes and
 * writes a dated snapshot of coarse, band-relative cost weights. Raw Artificial Analysis values are never written:
 * the free tier allows internal use only, and this repository is public.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { envFile, loadApiKey, missingApiKeyMessage } from "./artificial-analysis-key.mjs";

const name = "fetch-artificial-analysis-costs";
const usage = `Usage: node scripts/${name}.mjs [--date YYYY-MM-DD] [--out-dir DIR] [--dry-run] [--help]`;
const endpoint = "https://artificialanalysis.ai/api/v2/language/models/free";
const defaultOutDir = fileURLToPath(new URL("../extensions/router/data/cost-weights/", import.meta.url));
const maxPages = 50;

/**
 * Built-in router route (`provider/modelId:effort`) → Artificial Analysis model slug. Effort only appears in
 * Artificial Analysis display names, so the mapping is explicit. Keep it in step with
 * extensions/router/core/model-policy.ts.
 */
export const ROUTE_SLUGS = {
  "openai-codex/gpt-6-luna:low": "gpt-6-luna-low",
  "openai-codex/gpt-6-luna:medium": "gpt-6-luna-medium",
  "opencode-go/claude-haiku-5-5:low": "claude-haiku-5-5-low",
  "opencode-go/mimo-v2.6-flash:off": "mimo-v2-6-flash",
  "openai-codex/gpt-6.1-terra:low": "gpt-6-1-terra-low",
  "opencode-go/mimo-v2.6-pro:off": "mimo-v2-6-pro",
  // The undated slug has no Intelligence Index; the 1017 release is the one Pi serves.
  "opencode-go/deepseek-v4.1-flash:max": "deepseek-v4-1-flash-1017",
  "opencode/muse-ember-1.0:xhigh": "muse-ember-xhigh",
  "opencode-go/hy4:high": "tencent-hy4",
  "opencode/muse-ember-1.0:max": "muse-ember",
  "openai-codex/gpt-6.1-terra:medium": "gpt-6-1-terra-medium",
  "opencode-go/step-5:high": "step-5",
  "openai-codex/gpt-6.2-sol:low": "gpt-6-2-sol-low",
  "openai-codex/gpt-6.1-terra:high": "gpt-6-1-terra-high",
  "opencode-go/qwen4-max:high": "qwen4-max",
  "openai-codex/gpt-6.1-sol:medium": "gpt-6-1-sol-medium",
  "opencode-go/kimi-k3.1-pro:max": "kimi-k3-1-pro",
  "opencode-go/gemini-4-argon:high": "gemini-4-argon",
  "openai-codex/gpt-6.2-sol:medium": "gpt-6-2-sol-medium",
  "openai-codex/gpt-6.2-sol:high": "gpt-6-2-sol-high",
  "openai-codex/gpt-6.2-sol:xhigh": "gpt-6-2-sol-xhigh",
  "openai-codex/gpt-6.2-sol:max": "gpt-6-2-sol",
  "openai-codex/gpt-6.2-astra:high": "gpt-6-2-astra-high",
  "openai-codex/gpt-6.2-astra:xhigh": "gpt-6-2-astra-xhigh",
  "opencode/claude-fable-5-2:max": "claude-fable-5-2",
  // Scoped models added for #133. The bare slug is the top effort of the bridge or provider.
  "opencode-go/gpt-6-luna:low": "gpt-6-luna-low",
  "opencode-go/gpt-6-luna:medium": "gpt-6-luna-medium",
  "opencode-go/glm-5.3-flash:max": "glm-5-3-flash",
  "opencode-go/glm-5.3:max": "glm-5-3",
  "opencode-go/qwen3.8-max:high": "qwen3-8-max",
  "opencode-go/grok-4.7:high": "grok-4-7-high",
  "claude-bridge/claude-haiku-5-5:medium": "claude-haiku-5-5-medium",
  "claude-bridge/claude-haiku-5-5:high": "claude-haiku-5-5-high",
  "claude-bridge/claude-haiku-5-5:max": "claude-haiku-5-5",
  "claude-bridge/claude-sonnet-5-5:medium": "claude-sonnet-5-5-medium",
  "claude-bridge/claude-sonnet-5-5:high": "claude-sonnet-5-5-high",
  "claude-bridge/claude-sonnet-5-5:xhigh": "claude-sonnet-5-5-xhigh",
  "claude-bridge/claude-sonnet-5-5:max": "claude-sonnet-5-5",
  "claude-bridge/claude-opus-5-5:medium": "claude-opus-5-5-medium",
  "claude-bridge/claude-opus-5-5:high": "claude-opus-5-5-high",
  "claude-bridge/claude-opus-5-5:xhigh": "claude-opus-5-5-xhigh",
  "claude-bridge/claude-opus-5-5:max": "claude-opus-5-5",
  "antigravity/gemini-4-hydrogen:medium": "gemini-4-hydrogen-medium",
  "antigravity/gemini-4-hydrogen:high": "gemini-4-hydrogen-high",
  "antigravity/gemini-4-hydrogen:xhigh": "gemini-4-hydrogen",
  "antigravity/gemini-4-neon:low": "gemini-4-neon-low",
  "antigravity/gemini-4-neon:medium": "gemini-4-neon-medium",
  "antigravity/gemini-4-neon:high": "gemini-4-neon-high",
  "antigravity/gemini-4-neon:xhigh": "gemini-4-neon",
  "antigravity/gemini-4-carbon:medium": "gemini-4-carbon-medium",
  "antigravity/gemini-4-carbon:high": "gemini-4-carbon",
};

/**
 * Built-in routes without an Artificial Analysis listing, placed relative to a listed reference route.
 * `weightFactor` multiplies the reference route's band weight before normalizing the band to max 1.
 */
export const RELATIVE_ROUTES = {
  "github-copilot/mai-code-2-flash:low": { base: "openai-codex/gpt-6-luna:low", weightFactor: 1 / 0.98 },
  "github-copilot/mai-code-2-flash:medium": { base: "openai-codex/gpt-6-luna:medium", weightFactor: 1 / 0.98 },
};

export class FetchError extends Error {}

function describeStatus(response) {
  switch (response.status) {
    case 401: {
      return "the API key was rejected (401). Check ARTIFICIAL_ANALYSIS_API_KEY.";
    }
    case 403: {
      return "this key's tier does not cover the endpoint (403).";
    }
    case 410: {
      return "the endpoint was retired (410). See https://artificialanalysis.ai/data-api/docs.";
    }
    case 429: {
      const retry = response.headers.get("retry-after");
      return `the daily request limit is exhausted (429)${retry ? `; retry after ${retry} s` : ""}.`;
    }
    default: {
      return `the API answered ${String(response.status)}.`;
    }
  }
}

/** Every model on the free list endpoint, following `pagination.has_more`. */
export async function fetchModels(apiKey, fetchImpl = fetch) {
  const models = [];
  let intelligenceIndexVersion;
  for (let page = 1; page <= maxPages; page++) {
    const response = await fetchImpl(`${endpoint}?page=${String(page)}`, { headers: { "x-api-key": apiKey } });
    if (!response.ok) throw new FetchError(`Page ${String(page)}: ${describeStatus(response)}`);
    const body = await response.json();
    if (!Array.isArray(body?.data)) throw new FetchError(`Page ${String(page)}: unexpected response shape.`);
    models.push(...body.data);
    intelligenceIndexVersion ??= body.intelligence_index_version;
    if (!body.pagination?.has_more) return { models, intelligenceIndexVersion };
  }
  throw new FetchError(`Stopped after ${String(maxPages)} pages; pagination never ended.`);
}

/** Cost per task by route, plus routes Artificial Analysis no longer lists or does not price. */
export function costsByRoute(models, routeSlugs = ROUTE_SLUGS) {
  const bySlug = new Map(models.map((model) => [model.slug, model]));
  const costs = new Map();
  const intelligence = new Map();
  const missing = [];
  const unpriced = [];
  for (const [route, slug] of Object.entries(routeSlugs)) {
    const model = bySlug.get(slug);
    if (!model) {
      missing.push(`${route} (${slug})`);
      continue;
    }
    const cost = model.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost;
    if (typeof cost === "number" && cost > 0) costs.set(route, cost);
    else unpriced.push(route);
    intelligence.set(route, model.evaluations?.artificial_analysis_intelligence_index);
  }
  return { costs, intelligence, missing, unpriced };
}

/**
 * Cost weights relative to each band: 1 for the band's cheapest route per task, halving for each (rounded)
 * doubling of cost. Bands are normalized independently and rounded to powers of two, so the snapshot holds no
 * absolute costs. Routes in `relativeRoutes` are placed relative to their reference route before renormalizing
 * the band to max 1. Routes without a cost or relative placement are left out of every band.
 */
export function deriveBandWeights(costs, bands, relativeRoutes = RELATIVE_ROUTES) {
  const weights = {};
  for (const [band, routes] of Object.entries(bands)) {
    const priced = routes.filter((route) => costs.has(route));
    if (priced.length === 0) continue;
    const cheapest = Math.min(...priced.map((route) => costs.get(route)));
    const bandWeights = new Map(
      priced.map((route) => [route, 2 ** -Math.round(Math.log2(costs.get(route) / cheapest))]),
    );
    for (const route of routes) {
      if (bandWeights.has(route)) continue;
      const relative = relativeRoutes[route];
      const baseWeight = relative ? bandWeights.get(relative.base) : undefined;
      if (baseWeight !== undefined) bandWeights.set(route, baseWeight * relative.weightFactor);
    }
    const maxWeight = Math.max(...bandWeights.values());
    const scale = maxWeight > 1 ? 1 / maxWeight : 1;
    weights[band] = Object.fromEntries(
      [...bandWeights]
        .map(([route, weight]) => [route, scale === 1 ? weight : Number((weight * scale).toPrecision(12))])
        .sort(([a, wa], [b, wb]) => wb - wa || a.localeCompare(b)),
    );
  }
  return weights;
}

const ATTRIBUTION =
  "Weights derived by this repository from Artificial Analysis data; they are not Artificial Analysis values, " +
  "and Artificial Analysis does not endorse them.";

export function buildSnapshot(bands, { fetchedAt, intelligenceIndexVersion }) {
  return {
    source: "Artificial Analysis (https://artificialanalysis.ai): cost to run the Intelligence Index, per task",
    attribution: ATTRIBUTION,
    fetchedAt,
    intelligenceIndexVersion: intelligenceIndexVersion ?? null,
    method:
      "Derived weights only, relative within each archetype band: 1 = the band's cheapest route per task, " +
      "halved for each rounded doubling of cost, with manual relative placements normalized into the same band.",
    bands,
  };
}

const routeKey = (route) => `${route.provider}/${route.modelId}:${route.effort}`;

/** The router's built-in routes grouped by the archetype score band they fall in, with their scores. */
async function routerBands() {
  const { defaultRoutes } = await import("../extensions/router/core/model-policy.ts");
  const { DEFAULT_ARCHETYPE_POLICIES } = await import("../extensions/router/core/archetype.ts");
  const scores = new Map();
  for (const tier of ["micro", "low", "medium", "high"]) {
    for (const route of defaultRoutes(tier)) scores.set(routeKey(route), route.relativeIntelligence);
  }
  const bands = Object.fromEntries(
    Object.entries(DEFAULT_ARCHETYPE_POLICIES).map(
      ([
        archetype,
        {
          intelligenceRange: [min, max],
        },
      ]) => [archetype, [...scores].filter(([, score]) => score >= min && score <= max).map(([route]) => route)],
    ),
  );
  return { bands, scores };
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        help: { type: "boolean", short: "h" },
        "dry-run": { type: "boolean" },
        date: { type: "string" },
        "out-dir": { type: "string" },
      },
    }));
  } catch {
    // Do not echo unrecognized arguments, which might include a pasted key.
    console.error(usage);
    return 1;
  }
  if (values.help) {
    console.log(usage);
    console.log("Fetch Artificial Analysis cost per task and write derived cost ranks for router routes.");
    return 0;
  }
  if (values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) {
    console.error(`${name}: --date must be YYYY-MM-DD.`);
    return 1;
  }

  let apiKey;
  try {
    apiKey = loadApiKey();
  } catch {
    console.error(`${name}: Could not load ${envFile}.`);
    return 1;
  }
  if (!apiKey?.trim()) {
    console.error(`${name}: ${missingApiKeyMessage()}`);
    return 1;
  }

  let fetched;
  try {
    fetched = await fetchModels(apiKey.trim());
  } catch (error) {
    // FetchError messages never include the key; other errors (network) are summarized by type.
    console.error(`${name}: ${error instanceof FetchError ? error.message : `request failed (${error.name}).`}`);
    return 1;
  }

  const priced = costsByRoute(fetched.models);
  if (priced.missing.length > 0) {
    console.error(`${name}: Artificial Analysis no longer lists: ${priced.missing.join(", ")}. Update ROUTE_SLUGS.`);
    return 1;
  }
  for (const route of priced.unpriced) console.warn(`${name}: no cost per task for ${route}; left unweighted.`);
  const { bands, scores } = await routerBands();
  for (const route of scores.keys()) {
    if (!(route in ROUTE_SLUGS) && !(route in RELATIVE_ROUTES)) {
      console.warn(`${name}: built-in route ${route} has no slug in ROUTE_SLUGS or entry in RELATIVE_ROUTES.`);
    }
  }
  for (const [route, score] of priced.intelligence) {
    if (!scores.has(route)) console.warn(`${name}: ${route} is not a built-in route; check ROUTE_SLUGS.`);
    else if (score !== scores.get(route)) {
      console.warn(
        `${name}: ${route} relative intelligence ${String(scores.get(route))}, Artificial Analysis ${String(score)}.`,
      );
    }
  }

  const fetchedAt = new Date().toISOString();
  const date = values.date ?? fetchedAt.slice(0, 10);
  const weights = deriveBandWeights(priced.costs, bands);
  const snapshot = buildSnapshot(weights, { fetchedAt, intelligenceIndexVersion: fetched.intelligenceIndexVersion });
  const json = `${JSON.stringify(snapshot, undefined, 2)}\n`;
  if (values["dry-run"]) {
    process.stdout.write(json);
    return 0;
  }
  const outDir = resolve(values["out-dir"] ?? defaultOutDir);
  mkdirSync(outDir, { recursive: true });
  const file = resolve(outDir, `${date}.json`);
  writeFileSync(file, json);
  console.log(`Wrote cost weights for ${String(Object.keys(weights).length)} bands to ${file}.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
