#!/usr/bin/env node
import { parseArgs } from "node:util";

const usage = "Usage: node scripts/check-artificial-analysis.mjs [--help]";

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

  if (!process.env.ARTIFICIAL_ANALYSIS_API_KEY?.trim()) {
    console.error("check-artificial-analysis: ARTIFICIAL_ANALYSIS_API_KEY is not set. Export it and retry.");
    return 1;
  }

  console.log("ARTIFICIAL_ANALYSIS_API_KEY is set.");
  return 0;
}

process.exitCode = main();
