import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  assertOpenAiEnvAuthProfileStore,
  readCanonicalAuthProfileStoreText,
} from "../auth-profile-store-assertions.mjs";
import { releaseErrorSignatures } from "../release-scenarios/error-signatures.mjs";

const [step, ...args] = process.argv.slice(2);
const started = performance.now();
const result = spawnSync(process.env.OPENCLAW_E2E_CLI_BIN, args, {
  encoding: "utf8",
  timeout: 300_000,
  maxBuffer: 4 * 1024 * 1024,
});
const durationMs = Math.round(performance.now() - started);
if (result.error || result.status === null) {
  throw result.error ?? new Error("The CLI did not return an exit code");
}
const observations = {};
let failedExpectation;
const errorSignatures = releaseErrorSignatures(result.stderr);
if (result.status === 0) {
  if (step === "onboard") {
    const saved = readCanonicalAuthProfileStoreText(process.env.OPENCLAW_STATE_DIR);
    try {
      assertOpenAiEnvAuthProfileStore(saved, { rawKeyNeedle: process.env.OPENAI_API_KEY });
      observations.savedOpenAiEnvRef = true;
    } catch {
      observations.savedOpenAiEnvRef = false;
      failedExpectation = "Onboarding did not save the OpenAI key by reference";
    }
  } else if (step === "status") {
    const entries = JSON.parse(result.stdout);
    const status = entries.find((entry) => entry.agentId === "main")?.status;
    assert(status && typeof status.dbPath === "string", "Memory status did not identify its index");
    observations.searchMode = status.custom?.searchMode ?? null;
    observations.selectedModel = status.model ?? null;
    const db = new DatabaseSync(status.dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT DISTINCT model FROM memory_index_chunks WHERE path = ? ORDER BY model")
        .all("memory/2026-12-01.md");
      observations.indexedModel = rows.map((row) => row.model).join(",") || null;
      if (!observations.indexedModel || observations.indexedModel !== observations.selectedModel) {
        failedExpectation = "The stored note does not use the selected embedding model";
      }
    } finally {
      db.close();
    }
  } else if (step.startsWith("search-")) {
    const payload = JSON.parse(result.stdout);
    assert(Array.isArray(payload.results), "Memory search did not return results");
    observations.hits = payload.results.length;
    observations.noteFound = payload.results.some(
      (hit) =>
        hit.path === "memory/2026-12-01.md" && hit.snippet.includes(process.env.QA_MEMORY_NOTE),
    );
    observations.stale = payload.stale === true;
    if (!observations.noteFound || observations.stale) {
      failedExpectation = "Search did not return a fresh result containing the indexed note";
    }
  }
}
fs.appendFileSync(
  process.env.OPENCLAW_QA_ONBOARD_FINGERPRINT,
  JSON.stringify({
    step,
    durationMs,
    exitCode: result.status,
    observations,
    failedExpectation,
    errorSignatures,
  }) + "\n",
);
process.exitCode = result.status === 0 ? 0 : 80;
