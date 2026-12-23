import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { appendTranscriptEvent, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { createSessionSqliteMigrationRun } from "../infra/session-sqlite-migration-manifest.js";
import {
  closeOpenClawAgentDatabasesAsync,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { inspectSessionSqliteRecovery } from "./doctor-session-sqlite-recovery-inventory.js";
import {
  collectSessionSqliteMigrationFindings,
  formatSessionSqliteMigrationWarnings,
  readSessionSqliteMigrationStatus,
} from "./doctor-session-sqlite-warnings.js";
import { useDoctorSessionSqliteTestFixture } from "./doctor-session-sqlite.test-support.js";

const { createVerifiedRecoveryStore } = useDoctorSessionSqliteTestFixture();
const active = (file: string, sessionKey = "agent:main:live") => ({
  code: "active_sqlite_transcript_jsonl",
  sessionKey,
  message: `SQLite-backed session has a legacy JSONL transcript awaiting verification: ${file}. Run openclaw doctor --fix or openclaw doctor --session-sqlite recover with the Gateway stopped to verify, import any missing events, and archive the original.`,
});

it("revalidates completed migration findings without changing recovery evidence", async () => {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    const file = (name: string) => path.join(state.sessionsDir(), name);
    const storePath = file("sessions.json");
    const scope = { agentId: "main", sessionKey: "agent:main:live", storePath, env: state.env };
    for (const sessionId of ["live", "empty"]) {
      await replaceSessionEntry(
        { ...scope, sessionKey: `agent:main:${sessionId}` },
        { sessionId, updatedAt: 1 },
      );
    }
    await appendTranscriptEvent(
      { ...scope, sessionId: "live" },
      { type: "session", id: "live", version: 3 },
    );
    await closeOpenClawAgentDatabasesAsync();
    const sqlitePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const kept = file("kept.jsonl");
    fs.writeFileSync(kept, "{}\n");
    const missing = (sessionKey: string) => ({
      code: "transcript_missing",
      sessionKey,
      message: `Transcript file is missing: ${file(`${sessionKey.split(":").at(-1)}.jsonl`)}`,
    });
    const malformed = (name: string) => ({
      code: "transcript_malformed",
      sessionKey: scope.sessionKey,
      message: `${file(name)}: SyntaxError: invalid JSON. Only the readable prefix can be imported; the original remains protected for recovery.`,
    });
    fs.writeFileSync(file("broken.jsonl"), "{");
    fs.writeFileSync(file("repaired.jsonl"), "{}\n");
    const oldMissing = {
      ...missing(scope.sessionKey),
      message: `Transcript file is missing: ${file("older-generation.jsonl")}`,
    };
    const unresolved = [
      ...["agent:main:empty", "agent:main:main", "legacy"].map(missing),
      oldMissing,
      malformed("broken.jsonl"),
      { code: "historical_transcript_deferred", message: "Archive remains unverified" },
    ];
    const issues = [
      ...Array.from({ length: 12 }, (_, i) => active(file(`gone-${i}.jsonl`))),
      active(kept),
      active(file("gone-main.jsonl"), "agent:main:main"),
      missing(scope.sessionKey),
      missing("agent:main:pruned"),
      malformed("repaired.jsonl"),
      ...unresolved,
    ];
    const { manifest, manifestPath } = createSessionSqliteMigrationRun(state.env, [
      { agentId: "main", sqlitePath, storePath },
    ]);
    manifest.completedAt = manifest.failedAt = manifest.startedAt;
    Object.assign(manifest.targets[0]!, { issues, validationBeforeArchive: "passed" });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const original = fs.readFileSync(manifestPath);
    const warnings = readSessionSqliteMigrationStatus(state.env).warnings;
    expect(warnings).toEqual(
      [
        {
          code: "active_sqlite_transcript_jsonl",
          message: `SQLite-backed session has a legacy JSONL transcript awaiting verification: ${kept}. Run openclaw doctor --session-sqlite inspect to check current originals before choosing recovery.`,
        },
        ...unresolved,
      ].map((issue) => `${storePath}: [${issue.code}] ${issue.message}`),
    );
    expect(fs.readFileSync(manifestPath)).toEqual(original);

    await closeOpenClawAgentDatabasesAsync();
    fs.renameSync(sqlitePath, `${sqlitePath}.saved`);
    const missingStoreWarnings = readSessionSqliteMigrationStatus(state.env).warnings;
    expect(missingStoreWarnings).toHaveLength(issues.length);
    expect(missingStoreWarnings.join("\n")).not.toContain("Gateway stopped");
    fs.writeFileSync(sqlitePath, "not a database");
    expect(readSessionSqliteMigrationStatus(state.env).warnings).toHaveLength(issues.length);
    expect(fs.readFileSync(manifestPath)).toEqual(original);
  });
});

it("retains large diagnostic inventories in both status categories", async () => {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const { manifest, manifestPath } = createSessionSqliteMigrationRun(state.env, [
      { agentId: "main", storePath, sqlitePath: state.path("agent.sqlite") },
    ]);
    manifest.completedAt = manifest.startedAt;
    Object.assign(manifest.targets[0]!, {
      validationBeforeArchive: "passed",
      issues: Array.from({ length: 150_000 }, () => ({
        code: "entry_invalid",
        message: "Missing sessionId.",
      })),
    });
    const diagnostic = `${storePath}: [entry_invalid] Missing sessionId.`;
    for (const failed of [false, true]) {
      if (failed) {
        manifest.failedAt = manifest.startedAt;
      }
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const original = fs.readFileSync(manifestPath);
      const { warnings, historicalNotices } = readSessionSqliteMigrationStatus(state.env);
      const retained = failed ? warnings : historicalNotices;
      expect(retained).toHaveLength(150_000);
      expect(retained[0]).toBe(diagnostic);
      expect(retained.at(-1)).toBe(diagnostic);
      expect(failed ? historicalNotices : warnings).toEqual([]);
      expect(fs.readFileSync(manifestPath)).toEqual(original);
    }
  });
});

it("reports header-identity imports as historical once the migration validated", async () => {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const { manifest, manifestPath } = createSessionSqliteMigrationRun(state.env, [
      { agentId: "main", storePath, sqlitePath: state.path("agent.sqlite") },
    ]);
    const message = `${path.join(state.sessionsDir(), "old.jsonl")}: Header session ID new differs from filename ID old; using the header identity and preserving the original.`;
    manifest.completedAt = manifest.startedAt;
    Object.assign(manifest.targets[0]!, {
      validationBeforeArchive: "passed",
      issues: [{ code: "transcript_filename_mismatch", message }],
    });
    const notice = `${storePath}: [transcript_filename_mismatch] ${message}`;
    for (const failed of [false, true]) {
      if (failed) {
        manifest.failedAt = manifest.startedAt;
      }
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const { warnings, historicalNotices } = readSessionSqliteMigrationStatus(state.env);
      expect(failed ? warnings : historicalNotices).toEqual([notice]);
      expect(failed ? historicalNotices : warnings).toEqual([]);
    }
  });
});

it("keeps cleanup import proof after resolved warnings disappear", async () => {
  const { store, manifestPath, manifest } = await createVerifiedRecoveryStore();
  manifest.targets[0]!.issues.push(active(store.transcriptPath, "agent:main:main"));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const original = fs.readFileSync(manifestPath);
  const before = await inspectSessionSqliteRecovery({ cfg: {}, env: store.env });
  expect(before.totals.candidateBytes).toBeGreaterThan(0);
  expect(readSessionSqliteMigrationStatus(store.env).warnings).toEqual([]);
  expect(await inspectSessionSqliteRecovery({ cfg: {}, env: store.env })).toEqual(before);
  expect(fs.readFileSync(manifestPath)).toEqual(original);
});

it("bounds historical examples without presenting them as current failures or losing retained warning evidence", () => {
  const currentMessages = [
    "Current transcript is missing.",
    ...Array.from({ length: 6 }, (_, index) => `Current transcript ${index + 2} is missing.`),
  ];
  const targets = [
    {
      storePath: "/example/sessions.json",
      issues: [
        ...Array.from({ length: 7 }, (_, index) => ({
          code: "historical_transcript_deferred",
          message: `Historical claim ${index + 1} retained.`,
        })),
        ...currentMessages.map((message) => ({ code: "transcript_missing", message })),
      ],
    },
    {
      storePath: "/example/other-sessions.json",
      issues: [{ code: "historical_transcript_deferred", message: "Other store claim retained." }],
    },
  ];
  const findings = collectSessionSqliteMigrationFindings(targets, {});
  const historical = findings.filter((finding) => finding.category === "historical");
  const current = findings.filter((finding) => finding.category === "fix-now");
  expect(historical).toHaveLength(1);
  const summary = historical[0]!;
  expect(summary.message).toContain(
    "8 historical recovery notice(s); showing 5 example(s), 3 omitted",
  );
  expect(summary.message).not.toContain("Historical claim 6 retained.");
  expect(summary.message).not.toContain("Other store claim retained.");
  expect(summary.fixHint).toContain("--session-sqlite-all-agents --json");
  expect(summary.fixHint).toContain("No action needed if expected conversations are visible");
  expect(current.map((finding) => [finding.errorCode, finding.message])).toEqual(
    currentMessages.map((message) => ["transcript_missing", message]),
  );
  expect(formatSessionSqliteMigrationWarnings(targets, {}).join("\n")).toContain(
    "historical_transcript_deferred",
  );
  expect(targets[0]?.issues).toHaveLength(14);
});
