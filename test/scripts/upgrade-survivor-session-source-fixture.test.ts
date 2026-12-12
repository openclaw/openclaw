import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  assertLegacySessionSourceDisposition,
  recordLegacySessionSources,
} from "../../scripts/e2e/lib/upgrade-survivor/session-source-fixture.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

function seed() {
  const root = dirs.make("survivor-session-sources-");
  const state = path.join(root, "state");
  const sources = path.join(state, "agents/main/sessions");
  const artifacts = path.join(root, "artifacts");
  fs.mkdirSync(sources, { recursive: true });
  fs.mkdirSync(path.join(artifacts, "missing-load-path"), { recursive: true });
  fs.writeFileSync(path.join(artifacts, "missing-load-path/fixture.json"), "{}");
  const sourcePath = path.join(sources, "sessions.json");
  const bytes = JSON.stringify({ "agent:main:main": { sessionId: "seeded-session" } });
  fs.writeFileSync(sourcePath, bytes);
  fs.writeFileSync(path.join(sources, "seeded-session.jsonl"), '{"type":"session"}\n');
  vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_MISSING_LOAD_PATH_SEEDED", "1");
  vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT", artifacts);
  recordLegacySessionSources(state);
  const check = () =>
    assertLegacySessionSourceDisposition(path.join(state, "sessions/sessions.json"), "sqlite");
  return { state, sourcePath, bytes, check };
}

it("keeps exact live-source preservation and canonical ownership checks", () => {
  const fixture = seed();
  expect(fixture.check).not.toThrow();
  expect(() =>
    assertLegacySessionSourceDisposition(
      path.join(fixture.state, "sessions/sessions.json"),
      "file",
    ),
  ).toThrow("canonical SQLite");
  fs.writeFileSync(fixture.sourcePath, "changed");
  expect(fixture.check).toThrow(fixture.sourcePath);
});

it.each([
  "validated",
  "pending",
  "failed",
  "unvalidated",
  "wrong-path",
  "wrong-hash",
  "missing-archive",
])("accepts only exact validated completed archive evidence: %s", (kind) => {
  const fixture = seed();
  const archivePath = path.join(fixture.state, "archived-sessions.json");
  fs.writeFileSync(archivePath, kind === "wrong-hash" ? "changed" : fixture.bytes);
  fs.rmSync(fixture.sourcePath);
  const records = path.join(fixture.state, "session-sqlite-migration-runs");
  fs.mkdirSync(records);
  fs.writeFileSync(
    path.join(records, "run.json"),
    JSON.stringify({
      completedAt: kind === "pending" ? undefined : "2026-11-30T00:00:00.000Z",
      failedAt: kind === "failed" ? "2026-11-30T00:00:01.000Z" : undefined,
      targets: [
        {
          validationBeforeArchive: kind === "unvalidated" ? "pending" : "passed",
          completedMoves: [
            {
              sourcePath:
                kind === "wrong-path" ? `${fixture.sourcePath}.other` : fixture.sourcePath,
              archivePath,
            },
          ],
        },
      ],
    }),
  );
  if (kind === "missing-archive") {
    fs.rmSync(archivePath);
  }
  if (kind === "validated") {
    expect(fixture.check).not.toThrow();
  } else {
    expect(fixture.check).toThrow(fixture.sourcePath);
    fs.writeFileSync(fixture.sourcePath, fixture.bytes);
    expect(fixture.check).not.toThrow();
  }
});
