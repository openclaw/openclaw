import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  inspectPublishedDriverSqlite,
  markPublishedDriverSessionEntryValid,
  publishedDriverSqliteTargets,
} from "../../scripts/e2e/lib/upgrade-survivor/published-driver-sqlite.mjs";
import {
  assertPublishedDriverResidentVerification,
  publishedDriverActivationPath,
  publishedDriverFixtureVersion,
  readPublishedDriverConfigBackup,
  withPublishedDriverUpdate,
} from "../../scripts/e2e/lib/upgrade-survivor/published-driver-update.mjs";
import {
  type CanonicalSessionValidationRow,
  validateCanonicalSessionRow,
} from "../../src/config/sessions/session-canonical-row.js";
import { resolveExtendedStablePackage } from "../../src/infra/update-check.js";
import { LEGACY_ENTRY_VALIDITY_TRIGGERS_SQL } from "../../src/state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../src/state/openclaw-agent-schema.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { writeTarball } from "./prepublish-plugin-registry.fixture.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("requires durable resident verification of the exact candidate build", () => {
  const build = { version: "2026.12.2", buildId: "candidate-build" };
  const verification = {
    booted: true,
    serviceRunning: true,
    coreReady: true,
    versionMatch: true,
    runningVersion: build.version,
    runningBuildId: build.buildId,
  };
  expect(() => assertPublishedDriverResidentVerification(verification, build)).not.toThrow();
  expect(() =>
    assertPublishedDriverResidentVerification(
      { ...verification, runningBuildId: "old-build" },
      build,
    ),
  ).toThrow("candidate serving build");
});

it.each([
  ["2026.10.33", "2026.9.37", "2026.10.33"],
  ["2026.9.37", "2026.9.37", "2026.9.38"],
  ["2026.9.33", "2026.9.37", "2026.9.38"],
  ["2026.10.1", "2026.10.33", "2026.10.34"],
  ["2026.10.1", "2026.10.2", "2026.10.2"],
])("selects fixture %s from driver %s as %s", (candidate, driver, expected) => {
  expect(publishedDriverFixtureVersion(candidate, driver)).toBe(expected);
});

it.each([false, true])(
  "reads the driver's original config backup (release trial: %s)",
  (reportsRun) => {
    const root = dirs.make("published-driver-config-");
    const configPath = path.join(root, "openclaw.json");
    const packageRoot = path.join(root, "releases", "candidate", "openclaw");
    mkdirSync(packageRoot, { recursive: true });
    const original = {
      plugins: { entries: { "memory-wiki": { config: { ingest: { maxConcurrentJobs: 4 } } } } },
    };
    writeFileSync(configPath, JSON.stringify({ plugins: { enabled: false } }));
    writeFileSync(configPath + ".pre-update", JSON.stringify(reportsRun ? {} : original));
    if (reportsRun) {
      const preimage = configPath + ".pre-candidate-build";
      writeFileSync(preimage, JSON.stringify(original));
      writeFileSync(
        path.join(path.dirname(packageRoot), ".restore"),
        JSON.stringify({
          v: 1,
          runId: "published-driver-update",
          files: [
            { live: path.join(root, "unrelated.sqlite"), preimage: null },
            { live: configPath, preimage },
          ],
        }),
      );
    }
    expect(readPublishedDriverConfigBackup({ configPath, packageRoot, reportsRun })).toEqual(
      original,
    );
  },
);

it("does not substitute a legacy backup when the trial receipt omits the config", () => {
  const root = dirs.make("published-driver-missing-config-");
  const configPath = path.join(root, "openclaw.json");
  const packageRoot = path.join(root, "releases", "candidate", "openclaw");
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(configPath + ".pre-update", "{}");
  writeFileSync(
    path.join(path.dirname(packageRoot), ".restore"),
    JSON.stringify({ v: 1, runId: "published-driver-update", files: [] }),
  );
  expect(() =>
    readPublishedDriverConfigBackup({ configPath, packageRoot, reportsRun: true }),
  ).toThrow("Update restore manifest lost the original config backup");
});

it("resolves the exact candidate through the extended-stable selector without a tag or channel override", async () => {
  const runtime = dirs.make("published-driver-selector-");
  const version = "2026.10.33";
  const tarball = writeTarball(runtime, path.join(runtime, "candidate.tgz"), "openclaw", version);
  const env = { PATH: process.env.PATH };
  let registryUrl = "";
  await withPublishedDriverUpdate({
    fromVersion: "2026.9.37",
    toVersion: version,
    tarball,
    runtime,
    env,
    timeoutMs: 10_000,
    run: async (args: string[], updateEnv: NodeJS.ProcessEnv) => {
      expect(args).toEqual(["update", "--yes", "--json"]);
      expect(updateEnv.OPENCLAW_UPDATE_PACKAGE_SPEC).toBe("openclaw");
      registryUrl = updateEnv.NPM_CONFIG_REGISTRY!;
      expect(
        await resolveExtendedStablePackage({ installKind: "package", env: updateEnv }),
      ).toEqual({
        status: "resolved",
        selector: "extended-stable",
        version,
        packageSpec: "openclaw@2026.10.33",
      });
      const manifest = await (await fetch(registryUrl + "/openclaw/2026.10.33")).json();
      const archive = await fetch(manifest.dist.tarball);
      expect(Buffer.from(await archive.arrayBuffer())).toEqual(readFileSync(tarball));
    },
  });
  expect(env).toEqual({ PATH: process.env.PATH });
  // Check the listener directly: an injected HTTP proxy may answer 502 after shutdown.
  const listening = await new Promise<boolean>((resolve) => {
    const socket = connect(Number(new URL(registryUrl).port), "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
  expect(listening).toBe(false);
});

it.each([
  ["2026.9.7", "2026.10.1", []],
  ["2026.9.37", "2026.10.1", ["--channel", "stable"]],
  ["2026.10.33", "2026.10.34-first-hop.1", ["--channel", "stable"]],
  ["2026.10.34-first-hop.1", "2026.10.34-first-hop.2", []],
])(
  "retains explicit artifact updates from %s to %s",
  async (fromVersion, toVersion, channelArgs) => {
    const env = { PATH: process.env.PATH };
    const result = await withPublishedDriverUpdate({
      fromVersion,
      toVersion,
      tarball: "/candidate.tgz",
      runtime: dirs.make("published-driver-artifact-"),
      timeoutMs: 10_000,
      env,
      extra: ["--no-restart"],
      run: (args: string[], updateEnv: NodeJS.ProcessEnv) => {
        expect(args).toEqual([
          "update",
          "--yes",
          "--json",
          "--no-restart",
          "--tag",
          "/candidate.tgz",
          ...channelArgs,
        ]);
        expect(updateEnv).toBe(env);
        return 17;
      },
    });
    expect(result).toBe(17);
  },
);

it("seeds a session row that Gateway admission accepts", () => {
  const db = new DatabaseSync(":memory:");
  try {
    // Released agent schemas reset entry_valid to 0 after every raw insert.
    db.exec(OPENCLAW_AGENT_SCHEMA_SQL);
    db.exec(LEGACY_ENTRY_VALIDITY_TRIGGERS_SQL);
    const key = "agent:main:reclamation";
    const sessionId = "published-driver-reclamation";
    db.prepare(
      "INSERT INTO session_nodes(session_key,current_session_id,entry_json,updated_at) VALUES(?,?,?,?)",
    ).run(
      key,
      sessionId,
      JSON.stringify({ sessionId, updatedAt: 1_700_000_000_000 }),
      1_700_000_000_000,
    );
    const row = (): CanonicalSessionValidationRow => {
      const stored = db
        .prepare("SELECT entry_valid, entry_json FROM session_nodes WHERE session_key=?")
        .get(key);
      return {
        session_key: key,
        current_session_id: sessionId,
        entry_valid: Number(stored?.entry_valid),
        entry_json: String(stored?.entry_json),
        parent_session_key: null,
        spawned_by: null,
        fork_source_session_key: null,
        retained_window_id: null,
      };
    };
    expect(() => validateCanonicalSessionRow(row())).toThrow(
      `invalid persisted session row requires repair for ${key}`,
    );
    markPublishedDriverSessionEntryValid(db, key);
    expect(() => validateCanonicalSessionRow(row())).not.toThrow();
    expect(row().entry_valid).toBe(1);
  } finally {
    db.close();
  }
});

it("names the activation path from the steps the update ran", () => {
  const doctorWorker = {
    command:
      "/usr/local/bin/node /tmp/npm/lib/node_modules/openclaw/dist/infra/update-migrated-finalize.worker.js --doctor",
    exitCode: 0,
  };
  // 2026.11.7 bridges through the candidate's Doctor; no prepared release is selected.
  expect(
    publishedDriverActivationPath({
      updateSteps: [{ command: "npm i -g /tmp/openclaw-current.tgz", exitCode: 0 }, doctorWorker],
      recordedSteps: [{ step: "candidate-doctor" }, { step: "openclaw doctor" }],
    }),
  ).toBe("candidate-doctor");
  // 2026.12.3 activates a leased prepared release and runs no Doctor.
  expect(
    publishedDriverActivationPath({
      updateSteps: [{}, {}],
      recordedSteps: [{ step: "prepare:install" }, { step: "activating" }, { step: "restarting" }],
      selectedRelease: { leased: true },
    }),
  ).toBe("resident");
  // A failed Doctor worker converted nothing, so neither path is proven.
  expect(() =>
    publishedDriverActivationPath({
      updateSteps: [{ ...doctorWorker, exitCode: 1 }],
      recordedSteps: [{ step: "openclaw doctor" }],
    }),
  ).toThrow("Ambiguous update activation path");
  expect(() =>
    publishedDriverActivationPath({
      updateSteps: [doctorWorker],
      recordedSteps: [{ step: "activating" }],
      selectedRelease: { leased: true },
    }),
  ).toThrow("Ambiguous update activation path");
});

it("compares logical transcripts after SQLite reallocates their physical rowids", () => {
  const root = dirs.make("published-driver-transcript-");
  const sessionId = "published-driver-reclamation";
  const header = {
    type: "session",
    id: "published-driver-bootstrap",
    version: 3,
    timestamp: "2026-09-01T00:00:00.000Z",
    cwd: "/home/appuser",
  };
  const targets = publishedDriverSqliteTargets(root);
  for (const target of targets) {
    mkdirSync(path.dirname(target.path), { recursive: true });
    const db = new DatabaseSync(target.path);
    try {
      db.exec(`
        CREATE TABLE published_driver_retained(id INTEGER PRIMARY KEY, value TEXT);
        CREATE TABLE published_driver_discarded(id INTEGER PRIMARY KEY, value BLOB);
      `);
      db.prepare("INSERT INTO published_driver_retained VALUES(41,?)").run(
        "published update keeps π \0 雪",
      );
      if (!("agentId" in target)) {
        db.exec("CREATE TABLE node_worker_launches(launch_id TEXT PRIMARY KEY)");
        continue;
      }
      db.exec(`
        CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY, current_session_id TEXT);
        CREATE TABLE session_windows(session_id TEXT, session_key TEXT);
        CREATE TABLE transcript_events(session_id TEXT, seq INTEGER, event_json TEXT,
          PRIMARY KEY(session_id,seq));
        CREATE VIRTUAL TABLE session_transcript_fts USING fts5(text,session_id UNINDEXED,message_id UNINDEXED);
        CREATE TABLE session_transcript_fts_rows(id INTEGER PRIMARY KEY,session_id TEXT,message_id TEXT);
      `);
      db.prepare("INSERT INTO session_nodes VALUES(?,?)").run(
        `agent:${target.agentId}:bootstrap`,
        header.id,
      );
      db.prepare(
        "INSERT INTO transcript_events(rowid,session_id,seq,event_json) VALUES(1,?,0,?)",
      ).run(header.id, JSON.stringify(header));
      const key = `agent:${target.agentId}:reclamation`;
      db.prepare("INSERT INTO session_nodes VALUES(?,?)").run(key, sessionId);
      db.prepare("INSERT INTO session_windows VALUES(?,?)").run(sessionId, key);
      const insert = db.prepare(
        "INSERT INTO transcript_events(rowid,session_id,seq,event_json) VALUES(?,?,?,?)",
      );
      insert.run(40, sessionId, 0, JSON.stringify({ ...header, id: sessionId }));
      insert.run(
        41,
        sessionId,
        7,
        JSON.stringify({
          type: "message",
          id: "reclamation-kept",
          message: { role: "assistant", content: [{ type: "text", text: "saffronquasar 雪" }] },
        }),
      );
      db.prepare(
        "INSERT INTO session_transcript_fts(rowid,text,session_id,message_id) VALUES(-17,?,?,?)",
      ).run("saffronquasar 雪", sessionId, "reclamation-kept");
      db.prepare("INSERT INTO session_transcript_fts_rows VALUES(-17,?,?)").run(
        sessionId,
        "reclamation-kept",
      );
    } finally {
      db.close();
    }
  }
  const before = inspectPublishedDriverSqlite(root, 0);
  for (const target of targets.filter((candidate) => "agentId" in candidate)) {
    const db = new DatabaseSync(target.path);
    try {
      db.exec("UPDATE transcript_events SET rowid=rowid+100");
    } finally {
      db.close();
    }
  }
  const after = inspectPublishedDriverSqlite(root, 0);
  expect(after.map(({ transcript, logicalSha256 }) => ({ transcript, logicalSha256 }))).toEqual(
    before.map(({ transcript, logicalSha256 }) => ({ transcript, logicalSha256 })),
  );
});
