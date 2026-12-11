import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bytesToBase64url,
  formatEd25519PublicKey,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { readStoredClaw, writeStoredClaw } from "../gateway/openclaw-id/claw-store.js";
import {
  ephemeralMlDsa87,
  signedHybridIdentity,
} from "../gateway/openclaw-id/hybrid-identity.test-support.js";
import { linkedClaw } from "../gateway/openclaw-id/openclaw-id.test-support.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import { LEGACY_ROLLBACK_SOURCE } from "../update/legacy-rollback-source.js";
import { createTrialPending, resolvePrefix, writeTrial } from "../update/store.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { upgradeStateDirectory } from "./state-upgrade.js";

const releaseRoot = process.env.OPENCLAW_RELEASED_WRITER_PACKAGE;
const role = process.env.OPENCLAW_RELEASED_WRITER_ROLE;
const adapter = new URL("../../test/helpers/released-writer-package.mjs", import.meta.url);
let evidenceSequence = 0;

function recordEvidence(label: string, value: unknown) {
  const directory = process.env.RELEASED_WRITER_OUTPUT;
  if (!directory || (role !== "before" && role !== "candidate")) {
    throw new Error("Released-writer proof evidence directory and role are required.");
  }
  fs.writeFileSync(
    path.join(directory, `${role}-${++evidenceSequence}-${label}.json`),
    JSON.stringify(value) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
});

async function released(state: OpenClawTestState, action: "cycle", runId?: string) {
  const input = { root: releaseRoot, action, runId };
  const script = `import { runReleasedWriter } from ${JSON.stringify(adapter.href)};\nconsole.log("RELEASED_WRITER=" + JSON.stringify(await runReleasedWriter(${JSON.stringify(input)})));`;
  return await runNodeScript(["--input-type=module", "--eval", script], state.env, 120_000, {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    maxBuffer: 1024 * 1024,
    requireProcessTreeExit: true,
    executable: process.execPath,
  });
}

function result(output: Awaited<ReturnType<typeof released>>) {
  expect(output.error, output.stderr).toBeUndefined();
  expect(output.status, output.stderr).toBe(0);
  const line = output.stdout.split("\n").find((value) => value.startsWith("RELEASED_WRITER="));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice("RELEASED_WRITER=".length)) as {
    runId: string;
    transactionId: string;
    installKey?: string;
  };
}

function snapshot(state: OpenClawTestState) {
  using db = new DatabaseSync(state.statePath("state", "openclaw.sqlite"), { readOnly: true });
  return {
    header: db.prepare("PRAGMA user_version").get(),
    columns: db
      .prepare("SELECT name, type FROM pragma_table_info('config_machine_state') ORDER BY cid")
      .all(),
    schema: db.prepare("SELECT * FROM schema_meta ORDER BY meta_key").all(),
    content: db
      .prepare("SELECT * FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'")
      .get(),
    sentinel: db
      .prepare(
        "SELECT value_json FROM config_machine_state WHERE state_key = 'released-writer.sentinel'",
      )
      .get(),
    identities: db
      .prepare(
        "SELECT namespace, entry_key, value_json FROM plugin_state_entries WHERE plugin_id = 'core:openclaw-id' ORDER BY namespace, entry_key",
      )
      .all(),
  };
}

function recordCompleteState(state: OpenClawTestState, label: string) {
  using db = new DatabaseSync(state.statePath("state", "openclaw.sqlite"), { readOnly: true });
  const schema = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
    .all();
  const tables = schema.filter(
    (row) => row.type === "table" && !String(row.name).startsWith("sqlite_"),
  );
  const content = tables.map((row) => {
    const name = String(row.name);
    return { name, rows: db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() };
  });
  const value = { header: db.prepare("PRAGMA user_version").get(), schema, content };
  recordEvidence(label, value);
  return value;
}

async function fixture(operation: (state: OpenClawTestState, runId: string) => Promise<void>) {
  await withOpenClawTestState(
    {
      label: "released-writer-compatibility",
      scenario: "empty",
      env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
    },
    async (state) => {
      state.applyEnv();
      await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
      const before = result(await released(state, "cycle"));
      expect(before.installKey).toBe(fs.realpathSync(releaseRoot!));
      {
        using db = new DatabaseSync(state.statePath("state", "openclaw.sqlite"));
        db.prepare(
          "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
        ).run("released-writer.sentinel", '"retained"', 1);
      }
      await operation(state, before.runId);
    },
  );
}

async function prepareCurrentState(state: OpenClawTestState) {
  const lock = await acquireGatewayLock({
    env: state.env,
    role: "sqlite-maintenance",
    allowInTests: true,
  });
  expect(lock).not.toBeNull();
  try {
    const upgraded = await withLiveStateReads(() =>
      lock!.run(() => upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } })),
    );
    expect(upgraded.status).toMatch(/^(current|upgraded)$/u);
  } finally {
    await lock?.release();
  }
  await closeOpenClawStateDatabaseAsync();
}

async function trialRollback(state: OpenClawTestState, runId: string) {
  openClientCredentialCustody(state.env, { createIfMissing: true })?.close();
  const prefix = resolvePrefix(state.env);
  const target = path.join(prefix, "releases", "released-writer-candidate", "openclaw");
  fs.mkdirSync(target, { recursive: true });
  const pending = await createTrialPending(
    { runId, target, previous: releaseRoot!, version: VERSION },
    prefix,
  );
  await writeTrial({ ...pending, phase: "trial" }, prefix);
  await prepareCurrentState(state);
  const generation = resolveRuntimeServiceBuildId() ?? VERSION;
  runInNewContext(
    `${LEGACY_ROLLBACK_SOURCE}\nconst files=collectPreserved(stateDir,suffix,0,4,[]); retirePlans(stateDir,generation); restoreState(files,suffix);`,
    { fs, path, stateDir: state.stateDir, generation, suffix: `.pre-${generation}` },
  );
}

describe.runIf(Boolean(releaseRoot))("authentic released recovery writer", () => {
  it("released-before-control", async () => {
    await fixture(async (state, runId) => {
      const before = snapshot(state);
      const completeBefore = recordCompleteState(state, "before");
      expect(before.header).toEqual({ user_version: 42 });
      expect(before.columns.some((column) => column.name === "min_reader")).toBe(false);
      expect(result(await released(state, "cycle", runId)).runId).toBe(runId);
      expect(snapshot(state)).toEqual(before);
      const completeAfter = recordCompleteState(state, "after");
      expect(completeAfter.header).toEqual(completeBefore.header);
    });
  });

  it.runIf(role === "before")("published-failing-candidate", async () => {
    await fixture(async (state, runId) => {
      await trialRollback(state, runId);
      const before = snapshot(state);
      const completeBefore = recordCompleteState(state, "before");
      expect(before.columns.some((column) => column.name === "min_reader")).toBe(true);
      const recovery = await released(state, "cycle", runId);
      expect(recovery.status).not.toBe(0);
      expect(recovery.stderr).toMatch(/config_machine_state|min_reader|unexpected.column/iu);
      expect(snapshot(state)).toEqual(before);
      expect(recordCompleteState(state, "after")).toEqual(completeBefore);
    });
  });

  it.runIf(role === "candidate")("corrected-candidate", async () => {
    await fixture(async (state, runId) => {
      await trialRollback(state, runId);
      const before = snapshot(state);
      const completeBefore = recordCompleteState(state, "before");
      expect(before.header).toEqual({ user_version: 42 });
      expect(before.columns.some((column) => column.name === "min_reader")).toBe(false);
      expect(result(await released(state, "cycle", runId)).runId).toBe(runId);
      expect(snapshot(state)).toEqual(before);
      const completeAfter = recordCompleteState(state, "after");
      expect(completeAfter.header).toEqual(completeBefore.header);
    });
  });

  it.runIf(role === "candidate")("committed-hybrid-refusal", async () => {
    await fixture(async (state, runId) => {
      // Keep the authentic cold-open diagnostic before the current installation repairs its
      // released predecessor. The maintenance owner, not the identity store, owns that repair.
      try {
        await readStoredClaw();
      } catch (error) {
        const causes: { name: string; message: string; code?: unknown }[] = [];
        let current: unknown = error;
        const seen = new Set<Error>();
        while (current instanceof Error && !seen.has(current)) {
          seen.add(current);
          causes.push({
            name: current.name,
            message: current.message,
            code: "code" in current ? current.code : undefined,
          });
          current = current.cause;
        }
        recordEvidence("cold-open-error", { causes });
        recordCompleteState(state, "before-current-owner-preparation");
      }
      await closeOpenClawStateDatabaseAsync();
      await prepareCurrentState(state);
      vi.stubEnv("OPENCLAW_HYBRID_IDENTITY_EVALUATION", "1");
      const claw = await linkedClaw({ read: readStoredClaw, write: writeStoredClaw });
      const ml = ephemeralMlDsa87();
      const admission = { connectionId: "released-writer-proof", assertCurrent() {} };
      const prepared = await claw.authority.prepareIdentityUpgrade(
        {
          devicePub: formatEd25519PublicKey(claw.device.publicKey),
          mlDsaPublicKey: bytesToBase64url(ml.publicKey),
          operationId: "c".repeat(32),
        },
        admission,
      );
      const wire = await signedHybridIdentity({
        type: "MembershipChange",
        body: prepared.body,
        ed: claw.device,
        ml: ml.privateKey,
        mlPublicKey: ml.publicKey,
      });
      expect(await claw.authority.submit(wire, "local_operator", admission)).toMatchObject({
        ok: true,
      });
      await closeOpenClawStateDatabaseAsync();
      const before = snapshot(state);
      const completeBefore = recordCompleteState(state, "before");
      expect(before.content).toMatchObject({ value_json: "43" });
      expect(
        before.identities.some((entry) => String(entry.entry_key).startsWith("identity-key-set:")),
      ).toBe(true);
      const recovery = await released(state, "cycle", runId);
      expect(recovery.status).not.toBe(0);
      expect(recovery.stderr).toMatch(/schema|newer|reader/iu);
      expect(snapshot(state)).toEqual(before);
      expect(recordCompleteState(state, "after")).toEqual(completeBefore);
    });
  });
});
