#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";

const envFile = ".env.artificial-analysis";
const usage = "Usage: npm run router:check-artificial-analysis [-- --help]";

function loadApiKey() {
  if (process.env.ARTIFICIAL_ANALYSIS_API_KEY !== undefined) return process.env.ARTIFICIAL_ANALYSIS_API_KEY;

  try {
    const contents = readFileSync(new URL(`../${envFile}`, import.meta.url), "utf8");
    return parseEnv(contents).ARTIFICIAL_ANALYSIS_API_KEY;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { help: { type: "boolean", short: "h" } } }));
  } catch {
    // Do not echo unrecognized arguments, which might include a pasted key.
    console.error(usage);
    return 1;
  }
  if (values.help) {
    console.log(usage);
    console.log("Check whether ARTIFICIAL_ANALYSIS_API_KEY is set without calling the API.");
    return 0;
  }

  let apiKey;
  try {
    apiKey = loadApiKey();
  } catch {
    console.error(`check-artificial-analysis: Could not load ${envFile}.`);
    return 1;
  }

  if (!apiKey?.trim()) {
    console.error(
      `check-artificial-analysis: ARTIFICIAL_ANALYSIS_API_KEY is not set. Add it to ${envFile} or export it.`,
    );
    return 1;
  }

  console.log("ARTIFICIAL_ANALYSIS_API_KEY is set.");
  return 0;
}

process.exitCode = main();
