import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const envFile = ".env.artificial-analysis";

/**
 * An inherited ARTIFICIAL_ANALYSIS_API_KEY wins, even when blank; otherwise read the checkout's env file.
 * Callers must never print the returned value.
 */
export function loadApiKey() {
  if (process.env.ARTIFICIAL_ANALYSIS_API_KEY !== undefined) return process.env.ARTIFICIAL_ANALYSIS_API_KEY;

  try {
    const contents = readFileSync(new URL(`../${envFile}`, import.meta.url), "utf8");
    return parseEnv(contents).ARTIFICIAL_ANALYSIS_API_KEY;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Explains a missing or blank key, distinguishing a blank inherited variable that shadows the env file. */
export function missingApiKeyMessage() {
  if (process.env.ARTIFICIAL_ANALYSIS_API_KEY !== undefined) {
    return `ARTIFICIAL_ANALYSIS_API_KEY is set but empty in the environment, which takes precedence over ${envFile}. Unset it or give it a value.`;
  }
  return `ARTIFICIAL_ANALYSIS_API_KEY is not set. Add it to ${envFile} or export it.`;
}
