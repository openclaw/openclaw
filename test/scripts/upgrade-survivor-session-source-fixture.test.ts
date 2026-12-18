import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  assertLegacyFailureHistory,
  assertLegacySessionSourceDisposition,
  seedLegacyFailureHistory,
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

it.each([
  ["2026.9.37", 2],
  ["2026.10.35", 2],
  ["2026.12.14", 6],
] as const)(
  "keeps the exact base notice fixtures under their declared scenario at %s",
  (version, count) => {
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_PUBLISHED_BASELINE", "1");
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_KIND", "tarball");
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION", version);
    const fixtures = ["base", "saved-notice-history"].map((scenario) => {
      const root = dirs.make("survivor-notices-");
      const sessions = path.join(root, "agents/main/sessions");
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, "sessions.json"), "{}");
      vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_SCENARIO", scenario);
      vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT", root);
      seedLegacyFailureHistory(root);
      assertLegacyFailureHistory(root, "baseline");
      const file = path.join(root, "saved-notice-fixture.json");
      const fixture = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(fixture.scenario).toBe(scenario);
      expect(fixture.cases).toHaveLength(count);
      expect(
        Object.keys(JSON.parse(fs.readFileSync(path.join(sessions, "sessions.json"), "utf8"))),
      ).toHaveLength(count);
      const transcripts = fs
        .readdirSync(sessions)
        .filter((name) => name.endsWith(".jsonl"))
        .sort()
        .map((name) => fs.readFileSync(path.join(sessions, name), "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...fixture, cases: fixture.cases.slice(1) }));
      expect(() => assertLegacyFailureHistory(root, "baseline")).toThrow("fixture cases");
      return transcripts;
    });
    expect(fixtures[1]).toEqual(fixtures[0]);
  },
);

it.each([
  ["2026.12.15", "1", "tarball"],
  ["2026.12.14", "0", "tarball"],
  ["2026.12.14", "1", "npm"],
])(
  "refuses a dedicated notice seed rather than silently skipping %s/%s/%s",
  (version, published, kind) => {
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION", version);
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_PUBLISHED_BASELINE", published);
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_CANDIDATE_KIND", kind);
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_SCENARIO", "saved-notice-history");
    expect(() => seedLegacyFailureHistory("unused")).toThrow("source-bound published baseline");
    vi.stubEnv("OPENCLAW_UPGRADE_SURVIVOR_SCENARIO", "base");
    expect(() => seedLegacyFailureHistory("unused")).not.toThrow();
  },
);
