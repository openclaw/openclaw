#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeConfigDocBaselineArtifacts } from "../src/config/doc-baseline.js";
import {
  loadRatchetReference,
  loadRatchetSnapshot,
  reportRatchetWarnings,
  reportsMainRatchets,
} from "./lib/shrink-ratchet.mts";

const { values } = parseArgs({
  options: {
    check: { type: "boolean" },
    write: { type: "boolean" },
    staged: { type: "boolean" },
    "accept-growth": { type: "string", multiple: true },
  },
});
const checkOnly = values.check;

if (checkOnly && (values.write || values["accept-growth"])) {
  console.error("Run --check separately from --write and --accept-growth.");
  process.exit(1);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const result = await writeConfigDocBaselineArtifacts({
  repoRoot,
  check: checkOnly,
  acceptGrowth: values["accept-growth"],
});

if (result.countBudgetError !== undefined) {
  console.error(
    `Config baseline count budget invalid: ${result.countBudgetError}. Restore ${path.relative(repoRoot, result.countsPath)} from version control before regenerating.`,
  );
  process.exit(1);
}

if (checkOnly) {
  if (!result.changed) {
    console.log(
      `OK ${path.relative(repoRoot, result.hashPath)} and ${path.relative(repoRoot, result.countsPath)}`,
    );
    process.exit(0);
  }
  const matchesHead = (file: string) => {
    const relative = path.relative(repoRoot, file).split(path.sep).join("/");
    const text = (source: string) => source;
    return (
      loadRatchetReference(repoRoot, "HEAD", relative, text) ===
      loadRatchetSnapshot(repoRoot, relative, false, text)
    );
  };
  if (!result.hashChanged && result.countViolations.length > 0) {
    const entries = result.countViolations.map(({ message }) => message);
    if (reportsMainRatchets({ staged: false, prune: false })) {
      reportRatchetWarnings(path.relative(repoRoot, result.countsPath), [
        { title: "Config entry count budget", entries },
      ]);
      process.exit(0);
    }
    if (
      values.staged &&
      process.env.GITHUB_ACTIONS !== "true" &&
      matchesHead(result.hashPath) &&
      matchesHead(result.countsPath)
    ) {
      console.warn(
        "Warning: committed config counts differ from the historical budget.",
        ...entries,
      );
      process.exit(0);
    }
  }
  if (result.hashChanged) {
    console.error(
      [
        "Config baseline drift detected.",
        `Hash mismatch: ${path.relative(repoRoot, result.hashPath)}`,
        "If this config-surface change is intentional, run `pnpm config:docs:gen` and commit the updated hash file.",
        "If not intentional, treat this as docs drift or a possible breaking config change and fix the schema/help changes first.",
      ].join("\n"),
    );
  }
}

for (const violation of result.countViolations) {
  console.error(violation.message);
}
if (checkOnly) {
  process.exit(1);
}
if (result.countViolations.length > 0) {
  console.error("Regenerated config artifacts. The increases listed above remain blocked.");
  process.exit(1);
}

console.log(
  [
    `Wrote ${path.relative(repoRoot, result.hashPath)}`,
    `Wrote ${path.relative(repoRoot, result.countsPath)}`,
    `Wrote ${path.relative(repoRoot, result.jsonPaths.combined)} (gitignored, local only)`,
    `Wrote ${path.relative(repoRoot, result.jsonPaths.core)} (gitignored, local only)`,
    `Wrote ${path.relative(repoRoot, result.jsonPaths.channel)} (gitignored, local only)`,
    `Wrote ${path.relative(repoRoot, result.jsonPaths.plugin)} (gitignored, local only)`,
  ].join("\n"),
);
