#!/usr/bin/env node
// Writes the allowlist of UI e2e files that PR selection does not watch today. New files must
// get an owner watch instead; this list only shrinks.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  listUnwatchedUiE2eFiles,
  UI_E2E_UNWATCHED_ALLOWLIST_PATH,
} from "./lib/ci-ui-e2e-unwatched.mts";
import { writeGeneratedOutput } from "./lib/generated-output-utils.mts";

const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--check")) {
  throw new Error("Usage: node scripts/generate-ui-e2e-unwatched-allowlist.mts [--check]");
}
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const tracked = execFileSync("git", ["ls-files", "--", "ui/src", "extensions/*/browser"], {
  cwd: repoRoot,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);
const next = `${JSON.stringify(
  {
    generatedBy: "node scripts/generate-ui-e2e-unwatched-allowlist.mts",
    files: listUnwatchedUiE2eFiles(tracked),
  },
  null,
  2,
)}\n`;
const check = args.includes("--check");
const result = writeGeneratedOutput({
  check,
  next,
  outputPath: UI_E2E_UNWATCHED_ALLOWLIST_PATH,
  repoRoot,
});
if (check && result.changed) {
  throw new Error(
    "Stale UI e2e allowlist; run node scripts/generate-ui-e2e-unwatched-allowlist.mts",
  );
}
console.log(
  `[ui-e2e-unwatched] ${check ? "checked" : "generated"} ${UI_E2E_UNWATCHED_ALLOWLIST_PATH}`,
);
