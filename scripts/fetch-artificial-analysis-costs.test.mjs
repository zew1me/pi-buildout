import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultRoutes } from "../extensions/router/core/model-policy.ts";
import {
  FetchError,
  RELATIVE_ROUTES,
  ROUTE_SLUGS,
  buildSnapshot,
  costsByRoute,
  deriveBandWeights,
  fetchModels,
} from "./fetch-artificial-analysis-costs.mjs";

const fixtureValue = "fake-fixture-value";

function model(slug, cost, intelligence = 40) {
  return {
    slug,
    evaluations: { artificial_analysis_intelligence_index: intelligence },
    artificial_analysis_intelligence_index_cost:
      cost === undefined ? null : { total_cost: cost * 900, cost_per_task: { total_cost: cost } },
  };
}

function response(status, body, headers = {}) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), json: async () => body };
}

describe("fetchModels", () => {
  it("follows pagination and sends the key only as a header", async () => {
    const calls = [];
    const pages = [
      { intelligence_index_version: 5, pagination: { has_more: true }, data: [model("a", 1)] },
      { intelligence_index_version: 5, pagination: { has_more: false }, data: [model("b", 2)] },
    ];
    const result = await fetchModels(fixtureValue, async (url, init) => {
      calls.push({ url, init });
      return response(200, pages[calls.length - 1]);
    });
    assert.deepEqual(
      result.models.map((m) => m.slug),
      ["a", "b"],
    );
    assert.equal(result.intelligenceIndexVersion, 5);
    assert.match(calls[1].url, /\/api\/v2\/language\/models\/free\?page=2$/);
    assert.ok(
      calls.every(({ url, init }) => !url.includes(fixtureValue) && init.headers["x-api-key"] === fixtureValue),
    );
  });

  for (const [status, pattern, headers] of [
    [401, /rejected \(401\)/],
    [403, /tier does not cover/],
    [410, /retired \(410\)/],
    [429, /limit is exhausted \(429\); retry after 30 s/, { "retry-after": "30" }],
    [500, /answered 500/],
  ]) {
    it(`explains HTTP ${String(status)} without the key`, async () => {
      await assert.rejects(
        fetchModels(fixtureValue, async () => response(status, {}, headers)),
        (error) => error instanceof FetchError && pattern.test(error.message) && !error.message.includes(fixtureValue),
      );
    });
  }

  it("rejects an unexpected body", async () => {
    await assert.rejects(
      fetchModels(fixtureValue, async () => response(200, { error: "nope" })),
      /unexpected response shape/,
    );
  });
});

describe("costsByRoute", () => {
  it("reports routes whose slug is missing or unpriced", () => {
    const { costs, missing, unpriced } = costsByRoute([model("x", 0.5), model("y", undefined)], {
      "p/x:low": "x",
      "p/y:low": "y",
      "p/z:low": "z",
    });
    assert.deepEqual([...costs], [["p/x:low", 0.5]]);
    assert.deepEqual(unpriced, ["p/y:low"]);
    assert.deepEqual(missing, ["p/z:low (z)"]);
  });
});

describe("deriveBandWeights", () => {
  const costs = new Map([
    ["a", 1],
    ["b", 1.3],
    ["c", 4.2],
    ["d", 30],
  ]);

  it("normalizes each band to its own cheapest route in power-of-two steps", () => {
    assert.deepEqual(deriveBandWeights(costs, { low: ["a", "b", "c"], high: ["c", "d", "missing"] }), {
      low: { a: 1, b: 1, c: 0.25 },
      high: { c: 1, d: 0.125 },
    });
  });

  it("omits bands with no priced routes", () => {
    assert.deepEqual(deriveBandWeights(costs, { empty: ["missing"] }), {});
  });

  it("places relative routes and renormalizes the band when one beats the AA leader", () => {
    const derived = deriveBandWeights(
      costs,
      { low: ["rel", "a", "c"] },
      { rel: { base: "a", weightFactor: 1 / 0.98 } },
    );
    assert.deepEqual(derived, { low: { rel: 1, a: 0.98, c: 0.245 } });
  });

  it("builds a snapshot without raw costs", () => {
    const snapshot = buildSnapshot(deriveBandWeights(costs, { all: [...costs.keys()] }), {
      fetchedAt: "2026-12-05T00:00:00.000Z",
      intelligenceIndexVersion: 5,
    });
    assert.match(snapshot.attribution, /does not endorse/);
    const text = JSON.stringify(snapshot);
    for (const cost of [1.3, 4.2, 30]) assert.ok(!text.includes(String(cost)));
  });
});

describe("route slugs and committed snapshots", () => {
  const builtIn = new Set(
    ["micro", "low", "medium", "high"].flatMap((tier) =>
      defaultRoutes(tier).map((r) => `${r.provider}/${r.modelId}:${r.effort}`),
    ),
  );

  it("maps exactly the built-in routes across ROUTE_SLUGS and RELATIVE_ROUTES", () => {
    const slugKeys = Object.keys(ROUTE_SLUGS);
    const relativeKeys = Object.keys(RELATIVE_ROUTES);
    assert.deepEqual(
      slugKeys.filter((key) => key in RELATIVE_ROUTES),
      [],
    );
    assert.deepEqual(new Set([...slugKeys, ...relativeKeys]), builtIn);
    for (const [route, { base, weightFactor }] of Object.entries(RELATIVE_ROUTES)) {
      assert.ok(base in ROUTE_SLUGS, `${route} base ${base} must be in ROUTE_SLUGS`);
      assert.ok(Number.isFinite(weightFactor) && weightFactor > 0, `${route}: ${String(weightFactor)}`);
    }
  });

  it("commits only weights in (0, 1] for built-in routes, with 1 in every band", () => {
    const dir = new URL("../extensions/router/data/cost-weights/", import.meta.url);
    const files = readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .toSorted();
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.match(file, /^\d{4}-\d{2}-\d{2}\.json$/);
      const snapshot = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
      assert.equal(typeof snapshot.fetchedAt, "string");
      assert.match(snapshot.attribution, /derived .* Artificial Analysis does not endorse/);
      for (const weights of Object.values(snapshot.bands)) {
        const values = Object.values(weights);
        assert.ok(values.includes(1));
        const aaEntries = Object.entries(weights).filter(([route]) => !(route in RELATIVE_ROUTES));
        const aaMax = Math.max(...aaEntries.map(([, weight]) => weight));
        for (const [route, weight] of Object.entries(weights)) {
          // Older snapshots keep routes the router has since dropped; only the newest must match the route table.
          if (file === files.at(-1)) assert.ok(builtIn.has(route), route);
          assert.ok(weight > 0 && weight <= 1, `${route}: ${String(weight)}`);
          if (!(route in RELATIVE_ROUTES)) {
            assert.ok(Number.isInteger(Math.log2(weight / aaMax)), `${route}: ${String(weight)} vs ${String(aaMax)}`);
          }
        }
      }
    }
  });
});

describe("fetch-artificial-analysis-costs CLI", () => {
  const script = fileURLToPath(new URL("./fetch-artificial-analysis-costs.mjs", import.meta.url));
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [script, ...args], { env: { ...env, PATH: process.env.PATH }, encoding: "utf8" });

  it("shows help without a key", () => {
    const { status, stdout } = run(["--help"]);
    assert.equal(status, 0);
    assert.match(stdout, /^Usage:/);
  });

  it("rejects unexpected arguments without echoing them", () => {
    const { status, stdout, stderr } = run([fixtureValue]);
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.ok(!stderr.includes(fixtureValue));
  });

  it("rejects a malformed date before loading a key", () => {
    const { status, stderr } = run(["--date", "12/05/2026"], { ARTIFICIAL_ANALYSIS_API_KEY: fixtureValue });
    assert.equal(status, 1);
    assert.match(stderr, /--date must be YYYY-MM-DD/);
  });

  it("fails before calling the API when the inherited key is blank", () => {
    const { status, stderr } = run([], { ARTIFICIAL_ANALYSIS_API_KEY: " " });
    assert.equal(status, 1);
    assert.match(stderr, /ARTIFICIAL_ANALYSIS_API_KEY is set but empty in the environment/);
    assert.match(stderr, /Unset it or give it a value/);
  });
});
