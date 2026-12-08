import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function captureLegacySessionSources(stateDir) {
  const directory = path.join(stateDir, "agents", "main", "sessions");
  const sources = Object.fromEntries(
    fs.readdirSync(directory).map((name) => [
      name,
      createHash("sha256")
        .update(fs.readFileSync(path.join(directory, name)))
        .digest("hex"),
    ]),
  );
  assert(
    sources["sessions.json"],
    `Legacy session seed missing: ${path.join(directory, "sessions.json")}`,
  );
  return sources;
}

function usesMissingPathFixture() {
  // Artifact-only base/manual rows seed sessions without the missing-path scenario.
  return process.env.OPENCLAW_UPGRADE_SURVIVOR_MISSING_LOAD_PATH_SEEDED === "1";
}

function fixturePath() {
  return path.join(
    process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT,
    "missing-load-path/fixture.json",
  );
}

export function recordLegacySessionSources(stateDir) {
  if (!usesMissingPathFixture()) {
    return;
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath(), "utf8"));
  fixture.legacySessionSources = captureLegacySessionSources(stateDir);
  fs.writeFileSync(fixturePath(), `${JSON.stringify(fixture, null, 2)}\n`);
}

export function assertLegacySessionSourceDisposition(legacyStorePath, source) {
  if (!usesMissingPathFixture()) {
    assert(
      !fs.existsSync(legacyStorePath),
      `legacy sessions.json survived migration: ${legacyStorePath}`,
    );
    return;
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath(), "utf8"));
  assert.notEqual(source, "file", "Retained legacy sources must have canonical SQLite sessions");
  const stateDir = path.dirname(path.dirname(legacyStorePath));
  const directory = path.join(stateDir, "agents", "main", "sessions");
  let archivedMoves;
  for (const [name, expectedHash] of Object.entries(fixture.legacySessionSources)) {
    const sourcePath = path.join(directory, name);
    const digest = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (fs.existsSync(sourcePath) && digest(sourcePath) === expectedHash) {
      continue;
    }
    if (!archivedMoves) {
      const runsDir = path.join(stateDir, "session-sqlite-migration-runs");
      archivedMoves = fs.existsSync(runsDir)
        ? fs
            .readdirSync(runsDir)
            .filter((entry) => entry.endsWith(".json"))
            .flatMap((entry) => {
              const run = JSON.parse(fs.readFileSync(path.join(runsDir, entry), "utf8"));
              if (!run.completedAt || run.failedAt) {
                return [];
              }
              return run.targets.flatMap((target) =>
                target.validationBeforeArchive === "passed" ? (target.completedMoves ?? []) : [],
              );
            })
        : [];
    }
    assert(
      archivedMoves.some(
        (move) =>
          move.sourcePath === sourcePath &&
          fs.existsSync(move.archivePath) &&
          digest(move.archivePath) === expectedHash,
      ),
      `Seeded legacy session source is missing or changed in both live and validated archives: ${sourcePath}`,
    );
  }
}
