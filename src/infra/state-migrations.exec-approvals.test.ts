import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { EMPTY_LEGACY_SESSION_SURFACES } from "../plugins/legacy-session-surfaces.types.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { runClientCredentialOperation } from "./client-credential-store.js";
import { resolveExecApprovalsPath } from "./exec-approvals-config.js";
import { ExecApprovalsMigrationRequiredError } from "./exec-approvals-migration-gate.js";
import {
  readExecApprovalsConfigRow,
  serializeExecApprovals,
  writeExecApprovalsConfigRow,
} from "./exec-approvals-sqlite.js";
import { loadExecApprovals } from "./exec-approvals-store.js";
import { testing as execApprovalsStoreTesting } from "./exec-approvals-store.test-support.js";
import { resolveExecApprovalsLocked } from "./exec-approvals.js";
import { requestExecHostViaSocket } from "./exec-host.js";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "./kysely-sync.js";
import {
  detectLegacyStateMigrations,
  runLegacyStateMigrations,
} from "./state-migrations.doctor.js";
import {
  DOCTOR_CLAIM_SUFFIX,
  detectLegacyExecApprovals,
  migrateLegacyExecApprovals,
} from "./state-migrations.exec-approvals.js";
import { withGatewayLockHeld } from "./state-migrations.gateway-lock.test-support.js";
import { LegacyMigrationSourceClaim } from "./state-migrations.source-snapshot.js";

type MigrationDatabase = Pick<OpenClawStateKyselyDatabase, "migration_runs" | "migration_sources">;
const denyPolicy = { version: 1 as const, defaults: { security: "deny" as const }, agents: {} };
const emptyStub = { defaults: {}, agents: {} };
const oldSocket = { path: "/tmp/old.sock", token: "fixture" };
const nullUsagePolicy = {
  version: 1,
  agents: { main: { allowlist: [{ pattern: "/usr/bin/rg", lastUsedAt: null }] } },
};

const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(() => {
    vi.restoreAllMocks();
    closeOpenClawStateDatabaseForTest();
    execApprovalsStoreTesting.reset();
    envSnapshot.restore();
    cleanup();
  });
});

let stateDir: string;
let env: NodeJS.ProcessEnv;
let sourcePath: string;
function useStateDir(directory: string) {
  stateDir = directory;
  env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  sourcePath = resolveExecApprovalsPath(env);
  setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
}
beforeEach(() => useStateDir(tempDirs.make("openclaw-exec-approvals-migration-")));
const writeLegacy = (value: unknown, targetPath = sourcePath) =>
  fsp.writeFile(targetPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");

async function migrate(params: Partial<Parameters<typeof migrateLegacyExecApprovals>[0]> = {}) {
  return await migrateLegacyExecApprovals({
    env,
    stateDir,
    detected: detectLegacyExecApprovals({
      stateDir: params.stateDir ?? stateDir,
      doctorOnlyStateMigrations: true,
    }),
    ...params,
  });
}

function database() {
  return openOpenClawStateDatabase({ env }).db;
}

function receipt(run = false) {
  const db = database();
  const query = getNodeSqliteKysely<MigrationDatabase>(db);
  return run
    ? executeSqliteQueryTakeFirstSync(
        db,
        query.selectFrom("migration_runs").selectAll().where("id", "like", "exec-approvals-json:%"),
      )
    : executeSqliteQueryTakeFirstSync(
        db,
        query
          .selectFrom("migration_sources")
          .selectAll()
          .where("migration_kind", "=", "legacy-exec-approvals-json"),
      );
}

it("imports nullable and absent usage metadata and releases the runtime gate", async () => {
  const expected = {
    version: 1 as const,
    socket: { path: "/tmp/approvals.sock", token: "secret" },
    defaults: { security: "allowlist" as const, ask: "on-miss" as const },
    agents: {
      main: { allowlist: [{ pattern: "/usr/bin/rg", lastUsedAt: null, lastUsedCommand: null }] },
      "*": {
        allowlist: [
          { pattern: "/usr/bin/unused" },
          { pattern: "/usr/bin/used", lastUsedAt: 0, lastUsedCommand: "" },
        ],
      },
    },
  };
  await writeLegacy(expected);
  expect(detectLegacyExecApprovals({ stateDir }).hasLegacy).toBe(false);
  execApprovalsStoreTesting.reset();
  expect(() => loadExecApprovals()).toThrow(ExecApprovalsMigrationRequiredError);
  const result = await migrate();
  expect(result).toMatchObject({
    warnings: [],
    changes: ["Imported legacy exec approvals policy and local socket credentials."],
    notices: ["Removed retired exec approvals JSON after recording its migration decision."],
  });
  const imported = loadExecApprovals();
  expect(imported.defaults).toMatchObject(expected.defaults);
  expect(imported.socket?.token).toBeUndefined();
  expect(runClientCredentialOperation(env, { kind: "socket.read" })).toMatchObject({
    kind: "socket",
    socket: { socket_path: expected.socket.path, socket_token: expected.socket.token },
  });
  expect(readExecApprovalsConfigRow(database())?.raw_json).not.toContain(expected.socket.token);
  expect(imported.agents?.main?.allowlist).toEqual([
    { id: expect.any(String), pattern: "/usr/bin/rg" },
  ]);
  expect(imported.agents?.["*"]?.allowlist).toEqual([
    { id: expect.any(String), pattern: "/usr/bin/unused" },
    { id: expect.any(String), pattern: "/usr/bin/used", lastUsedAt: 0, lastUsedCommand: "" },
  ]);
  expect(fs.existsSync(sourcePath)).toBe(false);
  expect(receipt()).toMatchObject({
    removed_source: 1,
    source_record_count: 1,
    status: "completed",
    target_table: "exec_approvals_config",
  });
  expect(receipt(true)).toMatchObject({ status: "completed" });
});

it.each([
  { name: "empty unversioned stub", socket: undefined, canonical: "missing" },
  {
    name: "token-only stub",
    socket: { path: undefined, token: " fixture " },
    canonical: "missing",
  },
  { name: "socket stub with valid policy", socket: oldSocket, canonical: "valid" },
  { name: "socket stub with invalid policy", socket: oldSocket, canonical: "invalid" },
])("retires $name", async ({ socket, canonical }) => {
  const stub = { ...emptyStub, ...(socket ? { socket } : {}) };
  const claimed = canonical === "valid";
  if (canonical !== "missing") {
    writeExecApprovalsConfigRow({
      db: database(),
      file: denyPolicy,
      raw: canonical === "invalid" ? "{invalid" : undefined,
    });
  }
  const originalRow = readExecApprovalsConfigRow(database());
  const legacyPath = claimed ? `${sourcePath}.doctor-importing` : sourcePath;
  await writeLegacy(stub, legacyPath);
  const original = await fsp.readFile(legacyPath);
  if (canonical === "missing") {
    expect(() => loadExecApprovals()).toThrow(ExecApprovalsMigrationRequiredError);
  } else {
    expect(loadExecApprovals().defaults?.security).toBe("deny");
  }
  const result = await migrate();
  expect(result.warnings).toEqual([]);
  expectSourcesRemoved();
  const expectedSocket = {
    path: socket?.path?.trim() || undefined,
    token: socket?.token?.trim() || undefined,
  };
  if (canonical === "missing" && (expectedSocket.path || expectedSocket.token)) {
    expect(runClientCredentialOperation(env, { kind: "socket.read" })).toMatchObject({
      kind: "socket",
      socket: {
        socket_path: expectedSocket.path ?? null,
        socket_token: expectedSocket.token ?? null,
      },
    });
  } else {
    expect(readExecApprovalsConfigRow(database())).toEqual(originalRow);
  }
  expect(() => loadExecApprovals()).not.toThrow();
  const archives = (await fsp.readdir(stateDir)).filter((name) =>
    name.startsWith("exec-approvals.json.migrated."),
  );
  expect(archives).toHaveLength(1);
  expect(await fsp.readFile(`${stateDir}/${archives[0]}`)).toEqual(original);
  expect(receipt()).toMatchObject({ removed_source: 1, status: "completed" });
  await expect(migrate()).resolves.toEqual({ changes: [], warnings: [] });
});

it.runIf(process.platform !== "win32")(
  "keeps a running exec peer authenticated after retiring an empty socket stub",
  async () => {
    useStateDir(tempDirs.make("oc-ea-", "/tmp"));
    const socketPath = path.join(stateDir, "exec-approvals.sock");
    const originalToken = "synthetic-stable-socket-token";
    const sockets = new Set<net.Socket>();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let wire = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        wire += chunk;
      });
      socket.on("end", () => {
        const envelope = JSON.parse(wire) as {
          id: string;
          nonce: string;
          ts: number;
          requestJson: string;
          hmac: string;
        };
        const hmac = createHmac("sha256", originalToken)
          .update(`${envelope.nonce}:${envelope.ts}:${envelope.requestJson}`)
          .digest("hex");
        const response =
          envelope.hmac === hmac
            ? {
                ok: true,
                payload: { exitCode: 0, timedOut: false, success: true, stdout: "", stderr: "" },
              }
            : { ok: false, error: { code: "INVALID_REQUEST", message: "invalid auth" } };
        socket.end(`${JSON.stringify({ type: "exec-res", id: envelope.id, ...response })}\n`);
      });
    });
    try {
      const listening = once(server, "listening");
      server.listen(socketPath);
      await listening;
      await writeLegacy({
        ...emptyStub,
        socket: { path: socketPath, token: originalToken },
      });
      expect((await migrate({ env, stateDir })).warnings).toEqual([]);
      const resolved = await resolveExecApprovalsLocked(undefined, { requireSocket: true });
      await expect(
        requestExecHostViaSocket({
          socketPath: resolved.socketPath,
          token: resolved.token,
          request: { command: ["synthetic-no-execution"] },
          timeoutMs: 1_000,
        }),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  },
);

function invalidEntry(
  entry: unknown,
  problem: string,
  agentKey = "private-marker-agent",
): [string, string] {
  const raw = JSON.stringify({
    version: 1,
    socket: { path: "/private-marker/socket", token: "private-marker-token" },
    agents: {
      first: { allowlist: ["/usr/bin/true"] },
      [agentKey]: { allowlist: ["/usr/bin/true", entry] },
      third: { security: "deny" },
    },
  });
  return [raw, `agents entry #2.allowlist[1]${problem}`];
}

it.each<[string | Buffer, string]>([
  invalidEntry(
    { pattern: "private-marker", lastUsedAt: null, lastUsedCommand: 42 },
    ".lastUsedCommand: expected a string",
  ),
  [
    JSON.stringify({
      version: 1,
      defaults: { security: null },
      agents: { main: { allowlist: [{ pattern: "private-marker", lastUsedAt: null }] } },
    }),
    "defaults.security: expected a supported value",
  ],
  invalidEntry(
    {
      pattern: "/private-marker/pattern",
      lastUsedAt: { ["private-marker-value".repeat(1_000)]: "private-marker" },
      lastUsedCommand: 42,
    },
    ".lastUsedAt: expected a finite number",
    "private-marker-\n\u001b[31m".repeat(1_000),
  ),
  [
    JSON.stringify({ version: 1, socket: { token: { "private-marker": true } } }),
    "socket.token: expected a string",
  ],
  invalidEntry(42, ": expected a non-empty string or an object with a non-empty pattern"),
  invalidEntry("  ", ": expected a non-empty string"),
  invalidEntry({ pattern: "  " }, ".pattern: expected a non-empty string"),
  [
    JSON.stringify({ defaults: { security: "deny" }, agents: {} }),
    "version: expected a supported value",
  ],
  ["{malformed-private-marker", "invalid JSON syntax"],
  [Buffer.concat([Buffer.from("private-marker"), Buffer.from([0xff])]), "invalid UTF-8 encoding"],
])("preserves malformed bytes and a non-removal receipt (case %#)", async (raw, problem) => {
  const original = Buffer.from(raw);
  await fsp.writeFile(sourcePath, original);
  expect(() => loadExecApprovals()).toThrow(ExecApprovalsMigrationRequiredError);
  const result = await migrate();
  expect(result.changes).toEqual([]);
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]).toContain(problem);
  expect(result.warnings[0]).toContain(sourcePath);
  expect(result.warnings[0]).toContain("reconcile this file");
  expect(result.warnings[0]).not.toContain("doctor --fix");
  expect(result.warnings[0]!.length - sourcePath.length).toBeLessThan(400);
  expect(JSON.stringify(result)).not.toContain("private-marker");
  expect(fs.readFileSync(sourcePath)).toEqual(original);
  expect(fs.existsSync(`${sourcePath}.doctor-importing`)).toBe(false);
  const sourceReceipt = receipt();
  expect(sourceReceipt).toMatchObject({
    removed_source: 0,
    source_record_count: 0,
    status: "completed",
    source_size_bytes: original.length,
  });
  const report = {
    source: "legacy-exec-approvals-json",
    target: "exec_approvals_config",
    decision: "malformed-legacy-preserved",
    sourceSha256: createHash("sha256").update(original).digest("hex"),
    sourceValid: false,
    importedRecordCount: 0,
    preservedSqliteRecordCount: 0,
    removesSource: false,
  };
  expect(JSON.parse(sourceReceipt?.report_json ?? "null")).toEqual(report);
  expect(JSON.parse(receipt(true)?.report_json ?? "null")).toEqual(report);
  expect(JSON.stringify([sourceReceipt, receipt(true)])).not.toContain("private-marker");
  expect(readExecApprovalsConfigRow(database())).toBeUndefined();
  expect(() => loadExecApprovals()).toThrow(ExecApprovalsMigrationRequiredError);
  expect(await migrate()).toEqual(result);
  expect(fs.readFileSync(sourcePath)).toEqual(original);
  expect(() => loadExecApprovals()).toThrow(ExecApprovalsMigrationRequiredError);
});

it("removes a byte-identical source when canonical state already exists", async () => {
  const raw = serializeExecApprovals(denyPolicy);
  writeExecApprovalsConfigRow({ db: database(), file: denyPolicy, raw });
  await fsp.writeFile(sourcePath, raw, "utf8");
  const result = await migrate();
  expect(result.warnings).toEqual([]);
  expect(result.changes).toEqual(["Preserved byte-identical canonical SQLite exec approvals."]);
  expect(fs.existsSync(sourcePath)).toBe(false);
  expect(receipt()).toMatchObject({ removed_source: 1 });
});

it("preserves conflicting legacy bytes while canonical SQLite wins", async () => {
  writeExecApprovalsConfigRow({ db: database(), file: denyPolicy });
  await writeLegacy({ ...denyPolicy, defaults: { security: "full" } });
  const result = await migrate();
  expect(result.changes).toEqual([]);
  expect(result.warnings[0]).toContain("Conflicting legacy exec approvals remain");
  expect(result.warnings[0]).toContain(sourcePath);
  expect(result.warnings[0]).toContain("reconcile this file");
  expect(fs.existsSync(sourcePath)).toBe(true);
  expect(readExecApprovalsConfigRow(database())?.raw_json).toBe(serializeExecApprovals(denyPolicy));
  expect(receipt()).toMatchObject({ removed_source: 0 });
});

function detectForDoctor() {
  const detected = detectLegacyExecApprovals({ stateDir, doctorOnlyStateMigrations: true });
  return { planned: detected.hasLegacy, reported: detected.retainedWarning };
}

async function runDoctorGraph() {
  const config = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
  const detected = await detectLegacyStateMigrations({
    cfg: config,
    env,
    homedir: () => path.dirname(stateDir),
    doctorOnlyStateMigrations: true,
    legacySessionSurfaces: EMPTY_LEGACY_SESSION_SURFACES,
  });
  const result = await runLegacyStateMigrations({
    detected,
    config,
    env,
    legacySessionSurfaces: EMPTY_LEGACY_SESSION_SURFACES,
  });
  return { detected, result, step: (id: string) => result.stepReceipts.find((s) => s.id === id) };
}

async function retainConflict() {
  writeExecApprovalsConfigRow({ db: database(), file: denyPolicy });
  await writeLegacy({ ...denyPolicy, defaults: { security: "full" } });
  expect(detectForDoctor()).toEqual({ planned: true, reported: undefined });
  expect((await migrate()).warnings[0]).toContain("Conflicting legacy exec approvals remain");
  return await fsp.readFile(sourcePath, "utf8");
}

it("continues explicit Doctor repair past retained conflicting exec approvals", async () => {
  const nodeHostPath = path.join(stateDir, "node.json");
  writeExecApprovalsConfigRow({ db: database(), file: denyPolicy });
  await writeLegacy({ ...denyPolicy, defaults: { security: "full" } });
  const legacy = await fsp.readFile(sourcePath, "utf8");
  await fsp.writeFile(nodeHostPath, JSON.stringify({ version: 1, nodeId: "doctor-node" }));
  const first = await runDoctorGraph();
  expect(first.step("exec-approvals")?.refusal).toBeUndefined();
  expect(first.step("exec-approvals")?.warnings.join("\n")).toContain(
    "Conflicting legacy exec approvals remain",
  );
  expect(first.step("node-host")?.refusal).toBeUndefined();
  expect(first.result.changes).toContain("Migrated node-host config to shared SQLite state.");
  expect(fs.existsSync(nodeHostPath)).toBe(false);
  const recorded = receipt();

  // The next explicit Doctor run reports the recorded conflict without replanning the step.
  const second = await runDoctorGraph();
  expect(second.detected.preview).toEqual([]);
  expect(second.step("exec-approvals")).toMatchObject({
    outcome: "warning",
    warnings: [
      expect.stringContaining(`Conflicting legacy exec approvals remain at ${sourcePath}`),
    ],
  });
  expect(second.result.stepReceipts.filter((s) => s.outcome === "refused")).toEqual([]);
  expect(receipt()).toEqual(recorded);
  expect(await fsp.readFile(sourcePath, "utf8")).toBe(legacy);
  expect(readExecApprovalsConfigRow(database())?.raw_json).toBe(serializeExecApprovals(denyPolicy));
});

it("replans a retained conflict when the legacy file changes or a claim is interrupted", async () => {
  await retainConflict();
  expect(detectForDoctor()).toEqual({
    planned: false,
    reported: expect.stringContaining(`Conflicting legacy exec approvals remain at ${sourcePath}`),
  });
  // An interrupted Doctor claim renamed the retained source; recovery must run again.
  await fsp.rename(sourcePath, `${sourcePath}${DOCTOR_CLAIM_SUFFIX}`);
  expect(detectForDoctor()).toEqual({ planned: true, reported: undefined });
  expect((await migrate()).warnings[0]).toContain("Conflicting legacy exec approvals remain");
  expectSourceRetained();
  expect(detectForDoctor().planned).toBe(false);
  await writeLegacy({ ...denyPolicy, defaults: { security: "allowlist" } });
  expect(detectForDoctor()).toEqual({ planned: true, reported: undefined });
  expect((await migrate()).warnings[0]).toContain("Conflicting legacy exec approvals remain");
  expect(detectForDoctor().planned).toBe(false);
});

it("plans a retained conflict when its receipt cannot be read", async () => {
  await retainConflict();
  closeOpenClawStateDatabaseForTest();
  const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
  await fsp.writeFile(databasePath, "not a sqlite database");
  // An unreadable record is not proof of a settled outcome; detection plans and never throws.
  expect(detectForDoctor()).toEqual({ planned: true, reported: undefined });
});

// Boot planning and Doctor's claim read the legacy file under one policy. Each source here holds
// the retained bytes, so a planning reader that admitted it would skip the step Doctor refuses.
it.each([
  { name: "symlink", posixOnly: true },
  { name: "hard link", posixOnly: false },
  { name: "over-limit file", posixOnly: false },
  { name: "directory", posixOnly: false },
  { name: "FIFO", posixOnly: true },
])("plans what Doctor's reader refuses: $name", async ({ name, posixOnly }) => {
  if (posixOnly && process.platform === "win32") {
    return;
  }
  const legacy = await retainConflict();
  const copy = path.join(stateDir, "retained-copy.json");
  await fsp.rename(sourcePath, copy);
  if (name === "symlink") {
    await fsp.symlink(copy, sourcePath);
  } else if (name === "hard link") {
    await fsp.link(copy, sourcePath);
  } else if (name === "over-limit file") {
    const oversized = legacy + " ".repeat(4 * 1024 * 1024);
    await fsp.writeFile(sourcePath, oversized);
    // Record these exact bytes as retained so only the size limit can make planning reject them.
    const sha = createHash("sha256").update(oversized).digest("hex");
    database().prepare("UPDATE migration_sources SET source_sha256 = ?").run(sha);
  } else if (name === "directory") {
    await fsp.mkdir(sourcePath);
  } else {
    execFileSync("mkfifo", [sourcePath]);
  }
  expect(detectForDoctor()).toEqual({ planned: true, reported: undefined });
  const doctor = await migrate();
  expect(doctor.changes).toEqual([]);
  expect(doctor.warnings.join("\n")).not.toContain("Conflicting legacy exec approvals remain");
  expect(await fsp.readFile(copy, "utf8")).toBe(legacy);
});

it.each([
  { name: "matches the legacy bytes", canonical: "legacy", planned: true, security: "full" },
  { name: "is deleted", canonical: "deleted", planned: true, security: "full" },
  {
    name: "becomes another conflicting policy",
    canonical: "other",
    planned: false,
    security: "allowlist",
  },
])("decides a retained conflict again when canonical policy $name", async (scenario) => {
  const legacy = await retainConflict();
  const db = database();
  if (scenario.canonical === "deleted") {
    db.prepare("DELETE FROM exec_approvals_config").run();
  } else {
    const file =
      scenario.canonical === "legacy"
        ? JSON.parse(legacy)
        : { ...denyPolicy, defaults: { security: "allowlist" } };
    writeExecApprovalsConfigRow({
      db,
      file,
      raw: scenario.canonical === "legacy" ? legacy : undefined,
    });
  }
  expect(detectForDoctor().planned).toBe(scenario.planned);
  const result = await migrate();
  expect(result.warnings).toEqual(
    scenario.planned ? [] : [expect.stringContaining("Conflicting legacy exec approvals remain")],
  );
  // A replanned conflict resolves and retires the file; an unchanged decision keeps both.
  expect(fs.existsSync(sourcePath)).toBe(!scenario.planned);
  expect(receipt()).toMatchObject({ removed_source: scenario.planned ? 1 : 0 });
  const canonical = readExecApprovalsConfigRow(database())?.raw_json ?? "null";
  expect(JSON.parse(canonical).defaults.security).toBe(scenario.security);
});

it("repairs an invalid canonical row from validated legacy policy", async () => {
  const db = database();
  db.prepare(
    "INSERT INTO exec_approvals_config (config_key, raw_json, socket_path, has_socket_token, default_security, default_ask, default_ask_fallback, auto_allow_skills, agent_count, allowlist_count, updated_at_ms) VALUES ('current', '{invalid', NULL, 0, NULL, NULL, NULL, NULL, 0, 0, 1)",
  ).run();
  await writeLegacy(denyPolicy);
  const result = await migrate();
  expect(result.warnings).toEqual([]);
  expect(result.changes).toEqual([
    "Replaced an invalid SQLite exec approvals row with validated legacy state.",
  ]);
  expect(readExecApprovalsConfigRow(database())?.raw_json).toContain('"security": "deny"');
});

it("preserves changed source bytes before claim and writes no receipt", async () => {
  await writeLegacy({ version: 1, agents: {} });
  const verify = vi.spyOn(LegacyMigrationSourceClaim.prototype, "verify");
  verify.mockImplementationOnce(function (this: LegacyMigrationSourceClaim, ...args) {
    verify.mockRestore();
    fs.writeFileSync(sourcePath, serializeExecApprovals(denyPolicy));
    return this.verify(...args);
  });
  const result = await migrate();
  expect(result.warnings[0]).toContain("changed after migration loaded");
  expect(fs.existsSync(sourcePath)).toBe(true);
  expect(receipt()).toBeUndefined();
});

it.each([
  { name: "null-metadata import", value: nullUsagePolicy },
  { name: "empty stub retirement", value: emptyStub },
])("retains $name claim after cleanup failure and converges on retry", async ({ value }) => {
  await writeLegacy(value);
  vi.spyOn(LegacyMigrationSourceClaim.prototype, "remove").mockRejectedValueOnce(
    new Error("forced cleanup failure"),
  );
  const first = await migrate();
  expect(first.warnings[0]).toContain("cleanup failed");
  expect(fs.existsSync(`${sourcePath}.doctor-importing`)).toBe(true);
  expect(receipt()).toMatchObject({ removed_source: 0 });
  const second = await migrate();
  expect(second.warnings).toEqual([]);
  expectSourcesRemoved();
  expect(receipt()).toMatchObject({ removed_source: 1 });
});

it("requires exclusive state ownership and prints the stop-Gateway warning", async () => {
  await writeLegacy({ version: 1, agents: {} });
  const result = await withGatewayLockHeld(env, 18_791, () => migrate());
  expect(result.warnings[0]).toContain("Stop the Gateway");
  expect(fs.existsSync(sourcePath)).toBe(true);
  expect(receipt()).toBeUndefined();
});

function expectSourceRetained() {
  expect([sourcePath, `${sourcePath}.doctor-importing`].map((file) => fs.existsSync(file))).toEqual(
    [true, false],
  );
}

function expectSourcesRemoved() {
  expect([sourcePath, `${sourcePath}.doctor-importing`].map((file) => fs.existsSync(file))).toEqual(
    [false, false],
  );
}
