import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createDoctorConfigSnapshot } from "../../commands/doctor-config-snapshot.test-helpers.js";
import { noteStaleUpdateRuns } from "../../commands/doctor-update-run.js";
import * as startupConfigPreflight from "../../commands/startup-config-preflight.js";
import { clearRuntimeConfigSnapshot } from "../../config/config.js";
import { isVerbose, setVerbose } from "../../globals.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import {
  createUpdateRun,
  finishUpdateRun,
  recordUpdateRunStep,
} from "../../infra/update-run-ledger.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../state/openclaw-state-db.generated.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { TranscriptsStore } from "../../transcripts/store.js";
import { summarizeTranscripts } from "../../transcripts/summary.test-helpers.js";
import type { TranscriptSessionDescriptor } from "../../transcripts/types.js";
import { withConsoleLogsRoutedToStderrForJson } from "../json-output-mode.js";
import { testApi as configGuardTestApi } from "./config-guard.js";
import { registerPreActionHooks } from "./preaction.js";
import { captureStdout } from "./program.test-helpers.js";
import { registerTranscriptsCli } from "./register.transcripts.js";

const originalArgv = process.argv;
const originalTitle = process.title;
const originalVerbose = isVerbose();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let store: TranscriptsStore;

function sessionFixture(
  sessionId: string,
  fields: Partial<TranscriptSessionDescriptor> = {},
): TranscriptSessionDescriptor {
  return {
    sessionId,
    source: { providerId: "manual-transcript" },
    startedAt: "2026-05-22T10:00:00.000Z",
    ...fields,
  };
}

async function writeSession(sessionId: string): Promise<string> {
  const session = sessionFixture(sessionId);
  const utterance = { text: "Action item: Ship CLI", speaker: { label: "Sam" } };
  await store.writeSession(session);
  await store.appendUtteranceForSession(session, utterance);
  await store.writeSummary(summarizeTranscripts({ session, utterances: [utterance] }), session);
  return store.sessionDir(session);
}

async function runCli(args: string[], startup = false): Promise<string> {
  return captureStdout(async () => {
    const program = new Command().name("openclaw");
    registerTranscriptsCli(program);
    if (startup) {
      registerPreActionHooks(program, "test");
    }
    await program.parseAsync(["transcripts", ...args], { from: "user" });
  });
}

async function runJson(...args: string[]) {
  return JSON.parse(await runCli([...args, "--json"]));
}

describe("transcripts CLI", () => {
  beforeEach(() => {
    const stateDir = tempDirs.make("openclaw-transcripts-cli-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    store = new TranscriptsStore(path.join(stateDir, "transcripts"));
  });

  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    configGuardTestApi.resetConfigGuardStateForTests();
    clearRuntimeConfigSnapshot();
    process.argv = originalArgv;
    process.title = originalTitle;
    setVerbose(originalVerbose);
  });

  it("prints help successfully on stdout for bare transcripts", async () => {
    const previousExitCode = process.exitCode;
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      process.exitCode = 1;
      const output = await runCli([]);
      expect(output).toContain("Usage: openclaw transcripts [options] [command]");
      expect(output).toMatch(/^\s+help\b/m);
      expect(process.exitCode).toBe(0);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("keeps transcript output clean after a successful update with warnings", async () => {
    await writeSession("design-review");
    const outputs = [];
    for (const flags of [[], ["--json"]]) {
      const args = ["list", ...flags];
      outputs.push({ args, expected: await runCli(args) });
    }
    const run = createUpdateRun({ trigger: "cli" });
    const warning = "Recorded update warning";
    const warningStep = {
      step: "warning:openclaw doctor",
      status: "completed",
      detail: warning,
    } as const;
    recordUpdateRunStep(run.runId, warningStep);
    finishUpdateRun(run.runId, { status: "succeeded" });
    const snapshot = createDoctorConfigSnapshot();
    vi.spyOn(startupConfigPreflight, "runStartupConfigPreflight").mockImplementation(async () => {
      await noteStaleUpdateRuns();
      return { snapshot, baseConfig: snapshot.sourceConfig };
    });
    vi.stubEnv("OPENCLAW_SUPPRESS_NOTES", undefined);
    vi.stubEnv("NODE_NO_WARNINGS", process.env.NODE_NO_WARNINGS);
    expect(await captureStdout(() => noteStaleUpdateRuns())).toContain(warning);
    for (const { args, expected } of outputs) {
      configGuardTestApi.resetConfigGuardStateForTests();
      process.argv = ["node", "openclaw", "transcripts", ...args];
      const output = await withConsoleLogsRoutedToStderrForJson(
        process.argv,
        () => runCli(args, true),
        { restoreChanges: true },
      );
      expect(output).toBe(expected);
    }
    expect(await captureStdout(() => noteStaleUpdateRuns())).toContain(warning);
  });

  it("offers dated selectors for a repeated meeting ID", async () => {
    await store.writeSession(sessionFixture("standup"));
    await store.writeSession(sessionFixture("standup", { startedAt: "2026-05-21T10:00:00.000Z" }));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (const command of ["show", "path"]) {
      stderr.mockClear();
      await expect(runCli([command, "standup"])).rejects.toMatchObject({
        humanOutputWritten: true,
      });
      expect(stderr).toHaveBeenCalledWith(
        expect.stringMatching(/2026-05-22\/standup.*2026-05-21\/standup.*transcripts list/s),
      );
    }
  });

  it("keeps JSON inspection available before a summary exists", async () => {
    await store.writeSession(sessionFixture("active-session"));
    expect(await runJson("show", "active-session")).toMatchObject({
      session: { sessionId: "active-session" },
      summary: null,
    });
    expect(await runJson("path", "active-session")).toMatchObject({ exists: false });
    for (const command of ["show", "path"]) {
      await expect(runCli([command, "active-session"])).rejects.toHaveProperty("humanOutput");
    }
  });

  it("exports Markdown with malformed summary JSON and sanitizes control bytes for display", async () => {
    const sessionDir = await writeSession("legacy-summary");
    await runCli(["path", "legacy-summary", "--dir"]);
    const jsonPath = path.join(sessionDir, "summary.json");
    const originalJson = await fs.readFile(jsonPath);
    const markdown = "# Old\n\n- x\ty\n- \u001b[2J\u001b[31mAPPROVED\u001b[0m";
    const database = openOpenClawStateDatabase();
    const db = getNodeSqliteKysely<OpenClawStateKyselyDatabase>(database.db);
    executeSqliteQuerySync(
      database.db,
      db
        .updateTable("meeting_transcript_summaries")
        .set({ markdown, summary_json: "{malformed" })
        .where("session_id", "=", "legacy-summary"),
    );

    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect((await runJson("path", "legacy-summary", "--dir")).path).toBe(sessionDir);
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/summary\.json.*earlier export/));
    expect(await fs.readFile(path.join(sessionDir, "summary.md"), "utf8")).toBe(`${markdown}\n`);
    expect(await fs.readFile(jsonPath)).toEqual(originalJson);

    const output = await runCli(["show", "legacy-summary"]);
    expect(output).toContain("# Old\n\n- x\\ty\n- APPROVED");
    expect(output).not.toContain("\u001b");
  });

  it("sanitizes list selectors and text while escaping C1 bytes in JSON", async () => {
    const title = "\u001b[31mCSI \u009b31m injected \u007f\u0085 title\u001b[0m";
    const sessionId = "ansi-\u001b[31mprovider\u001b[0m";
    await store.writeSession(sessionFixture(sessionId, { title }));

    const text = await runCli(["list"]);
    expect(text.split("\t")[0]).toBe("2026-05-22/ansi--31mprovider-0m");
    expect(text).not.toContain("\u001b");
    const output = await runCli(["list", "--json"]);

    expect(/[\u007f-\u009f]/.test(output)).toBe(false);
    expect(output).toContain("\\u009b");
    const parsed = JSON.parse(output) as Array<{ sessionId: string; title: string }>;
    expect(parsed).toEqual([expect.objectContaining({ sessionId, title })]);
  });

  it("rejects conflicting path selectors before exporting artifacts", async () => {
    const sessionDir = await writeSession("design-review");
    await fs.rm(sessionDir, { recursive: true, force: true });

    for (const flags of [
      ["--metadata", "--transcript"],
      ["--dir", "--metadata"],
      ["--transcript", "--dir"],
      ["--dir", "--transcript", "--metadata", "--json"],
    ]) {
      await expect(runCli(["path", "design-review", ...flags])).rejects.toThrow(
        "Choose at most one of --dir, --metadata, or --transcript",
      );
      await expect(fs.stat(sessionDir)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("materializes metadata, transcript, and directory exports from SQLite", async () => {
    const sessionDir = await writeSession("design-review");
    await fs.rm(sessionDir, { recursive: true, force: true });

    const ownershipReads: string[] = [];
    const database = openOpenClawStateDatabase().db;
    observeMainThreadSql({
      onStatement: (sql) => {
        if (
          !database.isTransaction &&
          /^select\b/iu.test(sql) &&
          sql.includes("export_pending_json")
        ) {
          ownershipReads.push(sql);
        }
      },
    });

    for (const [flag, file, content] of [
      ["--metadata", "metadata.json", '"sessionId": "design-review"'],
      ["--transcript", "transcript.jsonl", '"text":"Action item: Ship CLI"'],
      ["--dir", "", undefined],
    ] as const) {
      const filePath = path.join(sessionDir, file);
      expect((await runCli(["path", "design-review", flag])).trim()).toBe(filePath);
      if (content) {
        await expect(fs.readFile(filePath, "utf8")).resolves.toContain(content);
      }
    }
    const summary = await runCli(["show", "design-review"]);
    expect(summary).toContain("Ship CLI");
    expect((await runJson("show", "design-review")).summary).toBe(summary);
    expect(await runJson("path", "design-review")).toMatchObject({
      path: path.join(sessionDir, "summary.md"),
      exists: true,
    });
    expect(ownershipReads, "standalone export ownership SQL on the caller thread").toEqual([]);
  });
});
