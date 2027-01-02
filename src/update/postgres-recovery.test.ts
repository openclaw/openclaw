import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHotSqliteRollbackJournal } from "../../test/helpers/sqlite-hot-journal.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as cryptoDigest from "../infra/crypto-digest.js";
import * as imageInspection from "../infra/database-engine/physical-store-inspection.js";
import * as physical from "../infra/database-engine/physical-store.js";
import * as durability from "../infra/directory-durability.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { observePostgresAgentClaimRelease } from "../infra/update-postgres-agent-claim-release.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { PostgresRecoveryDatabaseMismatchError } from "../snapshot/database-backup-errors.js";
import * as backup from "../snapshot/database-backup.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { admitOpenClawMaintenanceLiveAuthorityReads } from "../state/openclaw-state-maintenance-context.js";
import { publishStateUpgradeRestore } from "../state/state-upgrade-restore.js";
import { openCloneReceipt, receiptFile } from "./postgres-clone-receipt.js";
import {
  discardPreparedPostgresRecovery,
  ensurePreparedPostgresRecoveryReceipt,
  PreparedPostgresRecoveryRetainedError,
  discardUpdatePostgresRecovery,
  preparePostgresRecovery,
  prepareUpdatePostgresRecovery,
  reusePreparedPostgresRecovery,
  retainPreparedPostgresRecoveryImage,
  recordPreparedPostgresRecoveryPublication,
} from "./postgres-recovery.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["duplicate lease ID", "65 owned claims"] as const)(
  "rejects %s before binding any PostgreSQL agent claim",
  async (reason) => {
    const owner = {
      ownerId: randomUUID(),
      pid: 101,
      startTime: 1,
      stateDir: "/state",
      port: 19483,
    };
    const observer = observePostgresAgentClaimRelease(owner);
    const first = randomUUID();
    const count = reason === "duplicate lease ID" ? 2 : 65;
    for (let index = 0; index < count; index++) {
      observer.read(
        JSON.stringify({
          lease_id: reason === "duplicate lease ID" ? first : randomUUID(),
          agent_id: `agent-${index}`,
          path: `/state/agents/agent-${index}/agent/openclaw-agent.sqlite`,
          owner_pid: owner.pid,
          owner_start_time: owner.startTime,
          opened_at: 1,
          provenance: "process-v1:" + "a".repeat(64),
        }),
      );
    }
    const client = new Client();
    const query = vi.spyOn(client, "query").mockImplementation(() => {
      throw new Error("Unexpected database access");
    });
    await expect(observer.bind(client, "state", count)).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  },
);

function fingerprint(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function writeValue(file: string, value: string) {
  using db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS witness (value TEXT)");
  db.prepare("INSERT INTO witness VALUES (?)").run(value);
}

function copiedFixture(
  source: string,
  target: string,
  receipt?: Parameters<typeof backup.clonePostgresUpgrade>[6],
) {
  fs.copyFileSync(source, target);
  const namespace = `restore_${randomUUID().replaceAll("-", "")}`;
  const databaseIdentity = "a".repeat(64);
  if (receipt?.kind === "prepared") {
    using db = new DatabaseSync(path.join(path.dirname(target), "receipts.sqlite"));
    db.prepare(`INSERT INTO creating_postgres_recovery
      (kind, run_id, source_path, store_id, namespace, database_identity, anchor_name, anchor_sha256)
      VALUES ('prepared', ?, ?, 'test-store', ?, ?, ?, ?)`).run(
      receipt.runId,
      source,
      namespace,
      databaseIdentity,
      path.basename(target),
      fingerprint(target),
    );
  }
  return { namespace, databaseIdentity };
}

beforeEach(() => {
  vi.spyOn(physical, "readBackupEngine").mockReturnValue({
    engine: "postgres",
    namespace: "live",
    storeId: "test-store",
  });
  vi.spyOn(backup, "fingerprintPostgresBackup").mockImplementation(async (file) =>
    fingerprint(file),
  );
  vi.spyOn(backup, "fingerprintPostgresUpdate").mockImplementation(async (file) => ({
    generation: fingerprint(file),
    imageGeneration: fingerprint(file),
    contents: fingerprint(file),
    databaseIdentity: "a".repeat(64),
    refreshMetadata: false,
  }));
  vi.spyOn(backup, "refreshPostgresUpdateRecovery").mockImplementation(async (_source, anchor) =>
    fingerprint(anchor),
  );
  vi.spyOn(backup, "clonePostgresUpgrade").mockImplementation(async (...args) =>
    copiedFixture(args[0], args[1], args[6]),
  );
  vi.spyOn(backup, "retirePostgresUpgrade").mockResolvedValue();
  vi.spyOn(backup, "readPostgresBackupFamily").mockResolvedValue("state");
});

afterEach(() => vi.restoreAllMocks());

function fixture(relativeSource = "live.sqlite") {
  const root = dirs.make("prepared-postgres-");
  const releaseRoot = path.join(root, "release", "openclaw");
  fs.mkdirSync(releaseRoot, { recursive: true });
  const sourcePath = path.join(root, relativeSource);
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  writeValue(sourcePath, "before-capture");
  const runId = "prepared-run";
  const config = { database: { engine: "postgres" as const } };
  const prepare = () =>
    preparePostgresRecovery({ releaseRoot, runId, sourcePaths: [sourcePath], config });
  const targetPath = `${sourcePath}.pre-candidate`;
  const reuse = () =>
    reusePreparedPostgresRecovery({ releaseRoot, runId, sourcePath, targetPath, config });
  const ownedPaths = new Set([sourcePath]);
  const scope = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent() {},
    assertDatabaseAccess(databasePath) {
      if (!ownedPaths.has(databasePath)) {
        throw new Error("Fixture does not own this database");
      }
    },
  });
  const publish = (allowPreparedPostgres = true) =>
    scope.run(() =>
      publishStateUpgradeRestore(
        {
          file: path.join(root, "release", ".restore"),
          stateDir: root,
          runId,
          generation: "candidate",
          existing: undefined,
        },
        { targets: [{ path: sourcePath, engine: "postgres" }], config, allowPreparedPostgres },
      ),
    );
  return {
    root,
    releaseRoot,
    runId,
    config,
    sourcePath,
    targetPath,
    ownedPaths,
    prepare,
    reuse,
    scope,
    publish,
  };
}

it("reuses the unchanged online image through startup recovery without another copy", async () => {
  const f = fixture();
  expect(await f.prepare()).toEqual({ prepared: 1, changed: 0 });
  await f.publish();
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(1);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  expect(JSON.parse(fs.readFileSync(path.join(f.root, "release", ".restore"), "utf8"))).toEqual({
    v: 1,
    runId: f.runId,
    files: [
      { live: f.sourcePath, preimage: f.targetPath },
      ...["-wal", "-shm", "-journal", ".seal"].map((suffix) => ({
        live: f.sourcePath + suffix,
        preimage: null,
      })),
    ],
  });
});

it("recaptures the last acknowledged write instead of publishing the older image", async () => {
  const f = fixture();
  await f.prepare();
  writeValue(f.sourcePath, "acknowledged-after-capture");
  await f.publish();
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  using restored = new DatabaseSync(f.targetPath, { readOnly: true });
  expect(restored.prepare("SELECT value FROM witness").all()).toEqual([
    { value: "before-capture" },
    { value: "acknowledged-after-capture" },
  ]);
});

it("does not reuse a capture without exclusive maintenance ownership", async () => {
  const f = fixture();
  await f.prepare();
  await expect(f.reuse()).rejects.toThrow("exclusive maintenance ownership");
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("requires explicit agent custody in addition to the shared-state maintenance lease", async () => {
  const f = fixture("agents/main/agent/openclaw-agent.sqlite");
  await f.prepare();
  const scope = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent() {},
    assertDatabaseAccess(databasePath) {
      if (databasePath !== path.join(f.root, "state", "openclaw.sqlite")) {
        throw new Error("Shared-state lease does not admit this database path");
      }
    },
  });
  await expect(scope.run(f.reuse)).rejects.toThrow(
    "Shared-state lease does not admit this database path",
  );
  expect(fs.existsSync(f.targetPath)).toBe(false);
  expect(
    await scope.run(async () => {
      const agentScope = createOpenClawDatabaseMaintenanceScope({
        schemaMaintenance: true,
        assertOwnerCurrent() {},
        assertDatabaseAccess(databasePath) {
          if (databasePath !== f.sourcePath) {
            throw new Error("Agent lease does not admit this database path");
          }
        },
      });
      try {
        return await agentScope.run(f.reuse);
      } finally {
        await agentScope.close();
      }
    }),
  ).toBe(true);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it("refuses reuse while the source is admitted for live authority reads", async () => {
  const f = fixture();
  await f.prepare();
  await expect(
    f.scope.run(async () => {
      admitOpenClawMaintenanceLiveAuthorityReads(f.sourcePath);
      return f.reuse();
    }),
  ).rejects.toThrow("drained source custody");
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("rejects a changed source at cutover without modifying the original", async () => {
  const f = fixture();
  await f.prepare();
  writeValue(f.sourcePath, "new-write");
  const current = fingerprint(f.sourcePath);
  expect(await f.scope.run(f.reuse)).toBe(false);
  expect(fingerprint(f.sourcePath)).toBe(current);
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("does not retain a copy when the source changes during its capture", async () => {
  const f = fixture();
  vi.mocked(backup.clonePostgresUpgrade).mockImplementationOnce(async (...args) => {
    const result = copiedFixture(args[0], args[1], args[6]);
    writeValue(args[0], "acknowledged-during-capture");
    return result;
  });
  expect(await f.prepare()).toEqual({ prepared: 0, changed: 1 });
  expect(await f.scope.run(f.reuse)).toBe(false);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
});

it.each([1, 2, 3])(
  "recaptures when optional online fingerprint call %s is unavailable",
  async (failedCall) => {
    const f = fixture();
    const fingerprintUpdate = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
    let calls = 0;
    vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => {
      if (++calls === failedCall) {
        throw new Error("online fingerprint unavailable");
      }
      return fingerprintUpdate(...args);
    });
    expect(await f.prepare()).toEqual({ prepared: 0, changed: 1 });
    await f.publish();
    expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
    expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(failedCall === 1 ? 1 : 2);
  },
);

it("recaptures when the optional full-image fingerprint is unavailable", async () => {
  const f = fixture();
  const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => {
    if (args[3]) {
      throw new Error("online image fingerprint unavailable");
    }
    return scan(...args);
  });
  expect(await f.prepare()).toEqual({ prepared: 0, changed: 1 });
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
  await f.publish();
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it("preserves the capture and reports cleanup failure after an optional scan fails", async () => {
  const f = fixture();
  const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => {
    if (args[3]) {
      throw new Error("online image fingerprint unavailable");
    }
    return scan(...args);
  });
  vi.mocked(backup.retirePostgresUpgrade).mockRejectedValueOnce(new Error("retirement failed"));
  await expect(f.prepare()).rejects.toThrow("retirement failed");
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  expect(fs.readdirSync(root).filter((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))).toHaveLength(
    1,
  );
  expect(fs.existsSync(f.sourcePath)).toBe(true);
});

it("retains the copied image without starting retirement after fingerprint cancellation", async () => {
  const f = fixture();
  const controller = new AbortController();
  const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => {
    if (args[3]) {
      controller.abort(new Error("cancelled image scan"));
      throw new Error("image fingerprint unavailable");
    }
    return scan(...args);
  });
  await expect(
    preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath], signal: controller.signal }),
  ).rejects.toThrow("cancelled image scan");
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  expect(fs.readdirSync(root).filter((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))).toHaveLength(
    1,
  );
  await discardPreparedPostgresRecovery(f);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(root)).toBe(false);
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it.each(["changed source", "failed image scan", "failed copy"])(
  "propagates cancellation during retirement of the final %s capture",
  async (failure) => {
    const f = fixture();
    const controller = new AbortController();
    const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
    vi.mocked(backup.clonePostgresUpgrade).mockImplementationOnce(async (...args) => {
      const [source, target] = args;
      const result = copiedFixture(source, target, args[6]);
      args[5]?.(result);
      if (failure === "changed source") {
        writeValue(source, "acknowledged-during-capture");
      }
      if (failure === "failed copy") {
        throw new Error("copy failed");
      }
      return result;
    });
    vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => {
      if (failure === "failed image scan" && args[3]) {
        throw new Error("image unavailable");
      }
      return scan(...args);
    });
    vi.mocked(backup.retirePostgresUpgrade).mockImplementationOnce(async () => {
      controller.abort(new Error("preparation deadline expired during retirement"));
    });
    await expect(
      preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath], signal: controller.signal }),
    ).rejects.toThrow("preparation deadline expired during retirement");
    expect(backup.retirePostgresUpgrade).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      f.config,
      [f.sourcePath],
      "a".repeat(64),
      controller.signal,
      { run_id: f.runId, anchor_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    );
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    expect(fs.readdirSync(root)).toEqual(["receipts.sqlite"]);
    expect(fs.existsSync(f.targetPath)).toBe(false);
    expect(fs.existsSync(f.sourcePath)).toBe(true);
  },
);

it("propagates cancellation during an optional online fingerprint", async () => {
  const f = fixture();
  const controller = new AbortController();
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementationOnce(async () => {
    controller.abort(new Error("cancelled online scan"));
    throw new Error("fingerprint unavailable");
  });
  await expect(
    preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath], signal: controller.signal }),
  ).rejects.toThrow("cancelled online scan");
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("falls back if the cutover generation cannot be read", async () => {
  const f = fixture();
  await f.prepare();
  vi.mocked(backup.fingerprintPostgresUpdate).mockRejectedValueOnce(new Error("unavailable"));
  expect(await f.scope.run(f.reuse)).toBe(false);
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("does not hide ownership loss during a failed fingerprint read", async () => {
  const f = fixture();
  await f.prepare();
  let revoked = false;
  const scope = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertDatabaseAccess(databasePath) {
      if (databasePath !== f.sourcePath) {
        throw new Error("Fixture does not own this database");
      }
    },
    assertOwnerCurrent() {
      if (revoked) {
        throw new Error("ownership lost");
      }
    },
  });
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementationOnce(async () => {
    revoked = true;
    throw new Error("unavailable");
  });
  await expect(scope.run(f.reuse)).rejects.toThrow("ownership lost");
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("rejects changed recovery data even while the source is unchanged", async () => {
  const f = fixture();
  await f.prepare();
  vi.mocked(backup.fingerprintPostgresBackup).mockImplementation(async (file) =>
    file === f.sourcePath ? fingerprint(file) : "f".repeat(64),
  );
  expect(await f.scope.run(f.reuse)).toBe(false);
});

it("does not reuse an image from another update run", async () => {
  const f = fixture();
  await f.prepare();
  expect(
    await f.scope.run(() => reusePreparedPostgresRecovery({ ...f, runId: "different-run" })),
  ).toBe(false);
});

it("retires unused prepared images while protecting their live sources", async () => {
  const f = fixture();
  await f.prepare();
  await discardPreparedPostgresRecovery(f);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/\.postgres-recovery.*[a-f0-9]{64}\.sqlite$/u),
    f.config,
    [f.sourcePath],
    "a".repeat(64),
    undefined,
    { run_id: f.runId, anchor_sha256: fingerprint(f.sourcePath) },
  );
  expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".postgres-recovery"))).toBe(false);
  expect(fs.existsSync(f.sourcePath)).toBe(true);
});

it("retains the receipt when a recorded private anchor is missing", async () => {
  const f = fixture();
  await f.prepare();
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const receipt = path.join(root, "receipts.sqlite");
  const before = fingerprint(receipt);
  const anchor = fs.readdirSync(root).find((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))!;
  fs.unlinkSync(path.join(root, anchor));
  await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow(/missing|unknown/u);
  expect(fingerprint(receipt)).toBe(before);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("retains all anchors until a failed multi-image retirement can be retried", async () => {
  const f = fixture();
  const second = path.join(f.root, "second.sqlite");
  f.ownedPaths.add(second);
  writeValue(second, "second-store");
  await preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath, second] });
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const entries = fs.readdirSync(root).toSorted();
  const anchors = entries.filter((entry) => entry !== "receipts.sqlite");
  const before = anchors.map((entry) => fingerprint(path.join(root, entry)));
  vi.mocked(backup.retirePostgresUpgrade)
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(new Error("second retirement failed"));
  await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow("second retirement failed");
  expect(fs.readdirSync(root).toSorted()).toEqual(entries);
  expect(anchors.map((entry) => fingerprint(path.join(root, entry)))).toEqual(before);
  {
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
    expect(
      db.prepare("SELECT retired FROM prepared_postgres_recovery ORDER BY rowid").all(),
    ).toEqual([{ retired: 1 }, { retired: 0 }]);
  }
  await discardPreparedPostgresRecovery(f);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(3);
  expect(vi.mocked(backup.retirePostgresUpgrade).mock.calls[2]?.[0]).toBe(
    vi.mocked(backup.retirePostgresUpgrade).mock.calls[1]?.[0],
  );
  expect(fs.existsSync(root)).toBe(false);
});

it("removes redundant prepared anchors without retiring the adopted recovery image", async () => {
  const f = fixture();
  await f.prepare();
  expect(await f.scope.run(f.reuse)).toBe(true);
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const anchors = fs.readdirSync(root).filter((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name));
  expect(anchors).toHaveLength(1);
  expect(fingerprint(path.join(root, anchors[0]!))).toBe(fingerprint(f.targetPath));
  await discardPreparedPostgresRecovery({ ...f, activeAnchors: [f.sourcePath, f.targetPath] });
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  expect(fs.existsSync(root)).toBe(false);
  expect(fs.existsSync(f.targetPath)).toBe(true);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it("refuses cancellation before creating any recovery artifact", async () => {
  const f = fixture();
  const signal = AbortSignal.abort(new Error("cancelled"));
  await expect(
    preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath], signal }),
  ).rejects.toThrow("cancelled");
  expect(backup.fingerprintPostgresBackup).not.toHaveBeenCalled();
  expect(backup.fingerprintPostgresUpdate).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".postgres-recovery"))).toBe(false);
});

it("passes the preparation deadline to fingerprinting and copying", async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  await preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath], signal });
  expect(
    vi.mocked(backup.fingerprintPostgresBackup).mock.calls.every((call) => call[3] === signal),
  ).toBe(true);
  expect(vi.mocked(backup.clonePostgresUpgrade).mock.calls[0]?.[3]).toBe(signal);
  expect(
    vi.mocked(backup.fingerprintPostgresUpdate).mock.calls.every((call) => call[2] === signal),
  ).toBe(true);
});

it("retains incomplete artifacts instead of deleting their cleanup evidence", async () => {
  const f = fixture();
  await f.prepare();
  const evidence = path.join(
    path.dirname(f.releaseRoot),
    ".postgres-recovery",
    "incomplete.sqlite",
  );
  fs.writeFileSync(evidence, "retained evidence");
  await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow(
    "Incomplete prepared PostgreSQL recovery",
  );
  expect(fs.readFileSync(evidence, "utf8")).toBe("retained evidence");
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("does not reuse an online image after configuration becomes mixed-engine", async () => {
  const f = fixture();
  await f.prepare();
  expect(
    await f.scope.run(() =>
      reusePreparedPostgresRecovery({
        ...f,
        config: { database: { engine: "postgres", families: { workboard: { engine: "sqlite" } } } },
      }),
    ),
  ).toBe(false);
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("recaptures when startup discovers a mixed physical inventory", async () => {
  const f = fixture();
  await f.prepare();
  await f.publish(false);
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it.runIf(process.platform === "linux" && fs.existsSync("/dev/shm"))(
  "publishes the verified anchor across filesystems without losing its data",
  async (context) => {
    const f = fixture();
    const destination = dirs.make("cutover-anchor-", "/dev/shm");
    if (fs.statSync(destination).dev === fs.statSync(f.root).dev) {
      context.skip("This runner has no distinct fixture filesystem");
      return;
    }
    await f.prepare();
    const targetPath = path.join(destination, "recovery.sqlite");
    expect(await f.scope.run(() => reusePreparedPostgresRecovery({ ...f, targetPath }))).toBe(true);
    expect(fingerprint(targetPath)).toBe(fingerprint(f.sourcePath));
  },
);

it.each(["refused", "failed"] as const)(
  "recaptures rather than using a %s metadata refresh",
  async (failure) => {
    const f = fixture();
    vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (file) => ({
      generation: fingerprint(file),
      imageGeneration: fingerprint(file),
      contents: fingerprint(file),
      databaseIdentity: "a".repeat(64),
      refreshMetadata: true,
    }));
    await f.prepare();
    if (failure === "refused") {
      vi.mocked(backup.refreshPostgresUpdateRecovery).mockResolvedValue(false);
    } else {
      vi.mocked(backup.refreshPostgresUpdateRecovery).mockRejectedValue(
        new Error("refresh failed"),
      );
    }
    await f.publish();
    expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
    expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  },
);

it.each(["fingerprint", "receipt"] as const)(
  "recaptures without publishing a refreshed image after %s failure",
  async (failure) => {
    const f = fixture();
    vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (file) => ({
      generation: fingerprint(file),
      imageGeneration: fingerprint(file),
      contents: fingerprint(file),
      databaseIdentity: "a".repeat(64),
      refreshMetadata: true,
    }));
    await f.prepare();
    const file = path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite");
    if (failure === "receipt") {
      using db = new DatabaseSync(file);
      db.exec(`CREATE TRIGGER reject_refresh BEFORE UPDATE ON prepared_postgres_recovery
               BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
    } else {
      vi.mocked(backup.refreshPostgresUpdateRecovery).mockImplementation(
        async (_source, anchor) => {
          vi.mocked(backup.fingerprintPostgresBackup).mockRejectedValueOnce(
            new Error("refreshed image unavailable"),
          );
          return fingerprint(anchor);
        },
      );
    }
    const before = fingerprint(file);
    expect(await f.scope.run(f.reuse)).toBe(false);
    expect(backup.refreshPostgresUpdateRecovery).toHaveBeenCalledTimes(1);
    expect(fingerprint(file)).toBe(before);
    expect(fs.existsSync(f.targetPath)).toBe(false);
    const manifest = path.join(f.root, "release", ".restore");
    const rename = fs.renameSync;
    let publicationBeforeManifest: unknown;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === manifest) {
        using db = new DatabaseSync(file, { readOnly: true });
        publicationBeforeManifest = db
          .prepare(
            "SELECT run_id, source_path, database_identity, anchor_path, anchor_sha256 FROM published_postgres_recovery",
          )
          .all();
      }
      return rename(from, to);
    });
    await f.publish();
    expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
    expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
    expect(publicationBeforeManifest).toEqual([
      {
        run_id: f.runId,
        source_path: f.sourcePath,
        database_identity: "a".repeat(64),
        anchor_path: f.targetPath,
        anchor_sha256: fingerprint(f.targetPath),
      },
    ]);
    expect(fs.existsSync(manifest)).toBe(true);
  },
);

it("refuses reused-image publication when its receipt cannot be recorded", async () => {
  const f = fixture();
  await f.prepare();
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const file = path.join(root, "receipts.sqlite");
  {
    using db = new DatabaseSync(file);
    db.exec(`CREATE TRIGGER reject_publication BEFORE UPDATE OF published_anchor_sha256
             ON prepared_postgres_recovery
             BEGIN SELECT RAISE(ABORT, 'publication receipt unavailable'); END`);
  }
  const before = fingerprint(file);
  await expect(f.publish()).rejects.toThrow("publication receipt unavailable");
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
  expect(fs.existsSync(root)).toBe(true);
  expect(fingerprint(file)).toBe(before);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("does not hide ownership loss during failed refreshed-image verification", async () => {
  const f = fixture();
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (file) => ({
    generation: fingerprint(file),
    imageGeneration: fingerprint(file),
    contents: fingerprint(file),
    databaseIdentity: "a".repeat(64),
    refreshMetadata: true,
  }));
  await f.prepare();
  let revoked = false;
  const scope = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertDatabaseAccess(databasePath) {
      if (databasePath !== f.sourcePath) {
        throw new Error("Fixture does not own this database");
      }
    },
    assertOwnerCurrent() {
      if (revoked) {
        throw new Error("ownership lost");
      }
    },
  });
  vi.mocked(backup.refreshPostgresUpdateRecovery).mockImplementation(async (_source, anchor) => {
    vi.mocked(backup.fingerprintPostgresBackup).mockImplementationOnce(async () => {
      revoked = true;
      throw new Error("refreshed image unavailable");
    });
    return fingerprint(anchor);
  });
  await expect(scope.run(f.reuse)).rejects.toThrow("ownership lost");
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("refuses a changed metadata policy even when a recorded source digest matches", async () => {
  const f = fixture();
  await f.prepare();
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (file) => ({
    generation: fingerprint(file),
    imageGeneration: fingerprint(file),
    contents: fingerprint(file),
    databaseIdentity: "a".repeat(64),
    refreshMetadata: true,
  }));
  expect(await f.scope.run(f.reuse)).toBe(false);
  expect(backup.refreshPostgresUpdateRecovery).not.toHaveBeenCalled();
});

it("keeps the adopted namespace when a second-store publication fails before the manifest", async () => {
  const f = fixture();
  const second = path.join(f.root, "second.sqlite");
  f.ownedPaths.add(second);
  writeValue(second, "second-store");
  await f.prepare();
  vi.spyOn(imageInspection, "readBackupEngineImage").mockReturnValue({
    engine: "postgres",
    storeId: "test-store",
    namespace: "prepared",
  });
  const publish = () =>
    f.scope.run(() =>
      publishStateUpgradeRestore(
        {
          file: path.join(f.root, "release", ".restore"),
          stateDir: f.root,
          runId: f.runId,
          generation: "candidate",
          existing: undefined,
        },
        {
          targets: [
            { path: f.sourcePath, engine: "postgres" },
            { path: second, engine: "postgres" },
          ],
          config: f.config,
          allowPreparedPostgres: true,
        },
      ),
    );
  vi.mocked(backup.clonePostgresUpgrade).mockRejectedValueOnce(
    new Error("second store unavailable"),
  );
  await expect(publish()).rejects.toThrow("second store unavailable");
  expect(fs.existsSync(f.targetPath)).toBe(true);
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
  await publish();
  expect(
    vi.mocked(backup.retirePostgresUpgrade).mock.calls.map(([anchor]) => anchor),
  ).not.toContain(f.targetPath);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  expect(fingerprint(`${second}.pre-candidate`)).toBe(fingerprint(second));
});

it("excludes ordinary file preimages from prepared database retirement", async () => {
  const f = fixture();
  const ordinary = path.join(f.root, "settings.json");
  fs.writeFileSync(ordinary, '{"value":"preserved"}');
  await f.prepare();
  writeValue(f.sourcePath, "acknowledged-after-capture");
  vi.mocked(backup.retirePostgresUpgrade).mockImplementation(async (_anchor, _config, active) => {
    if (active.some((file) => file.startsWith(ordinary))) {
      throw new Error("Not a database anchor");
    }
  });
  await f.scope.run(() =>
    publishStateUpgradeRestore(
      {
        file: path.join(f.root, "release", ".restore"),
        stateDir: f.root,
        runId: f.runId,
        generation: "candidate",
        existing: undefined,
      },
      {
        targets: [
          { path: f.sourcePath, engine: "postgres" },
          { path: ordinary, engine: "file" },
        ],
        config: f.config,
        allowPreparedPostgres: true,
      },
    ),
  );
  expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".postgres-recovery"))).toBe(false);
  expect(fs.readFileSync(`${ordinary}.pre-candidate`, "utf8")).toBe(
    fs.readFileSync(ordinary, "utf8"),
  );
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    f.config,
    [f.sourcePath, f.targetPath],
    "a".repeat(64),
    undefined,
    { run_id: f.runId, anchor_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
  );
});

it("binds metadata refresh and full-image verification to the recorded database", async () => {
  const f = fixture();
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (file) => ({
    generation: fingerprint(file),
    imageGeneration: fingerprint(file),
    contents: fingerprint(file),
    databaseIdentity: "a".repeat(64),
    refreshMetadata: true,
  }));
  await f.prepare();
  expect(await f.scope.run(f.reuse)).toBe(true);
  expect(backup.refreshPostgresUpdateRecovery).toHaveBeenCalledExactlyOnceWith(
    f.sourcePath,
    expect.any(String),
    f.config,
    "a".repeat(64),
    fingerprint(f.sourcePath),
    undefined,
  );
  expect(backup.fingerprintPostgresBackup).toHaveBeenLastCalledWith(
    expect.any(String),
    f.config,
    undefined,
    undefined,
    "a".repeat(64),
  );
});

it("recaptures when the verified image differs from the refresh connection's digest", async () => {
  const f = fixture();
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (file) => ({
    generation: fingerprint(file),
    imageGeneration: fingerprint(file),
    contents: fingerprint(file),
    databaseIdentity: "a".repeat(64),
    refreshMetadata: true,
  }));
  await f.prepare();
  const receipt = path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite");
  const before = fingerprint(receipt);
  vi.mocked(backup.refreshPostgresUpdateRecovery).mockResolvedValue("0".repeat(64));
  expect(await f.scope.run(f.reuse)).toBe(false);
  expect(fs.existsSync(f.targetPath)).toBe(false);
  expect(fingerprint(receipt)).toBe(before);
  await f.publish();
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it.each(
  ([true, false] as const).flatMap((allowPreparedPostgres) =>
    (["copy", "preimage", "live reads"] as const).map((phase) => ({
      allowPreparedPostgres,
      phase,
    })),
  ),
)(
  "refuses fallback publication when drained custody is lost after $phase with reuse=$allowPreparedPostgres",
  async ({ phase, allowPreparedPostgres }) => {
    const f = fixture();
    let revoked = false;
    const scope = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertDatabaseAccess(file) {
        if (file !== f.sourcePath) {
          throw new Error("Fixture does not own this database");
        }
      },
      assertOwnerCurrent() {
        if (revoked) {
          throw new Error("ownership lost");
        }
      },
    });
    const copy = vi.mocked(backup.clonePostgresUpgrade).getMockImplementation()!;
    vi.mocked(backup.clonePostgresUpgrade).mockImplementation(async (...args) => {
      const result = await copy(...args);
      if (phase === "copy") {
        revoked = true;
      } else if (phase === "live reads") {
        admitOpenClawMaintenanceLiveAuthorityReads(f.sourcePath);
      }
      return result;
    });
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (phase === "preimage" && String(to) === f.targetPath) {
        revoked = true;
      }
    });
    await expect(
      scope.run(() =>
        publishStateUpgradeRestore(
          {
            file: path.join(f.root, "release", ".restore"),
            stateDir: f.root,
            runId: f.runId,
            generation: "candidate",
            existing: undefined,
          },
          {
            targets: [{ path: f.sourcePath, engine: "postgres" }],
            config: f.config,
            allowPreparedPostgres,
          },
        ),
      ),
    ).rejects.toThrow(/ownership lost|drained source custody/u);
    expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
    if (phase !== "preimage") {
      expect(fs.existsSync(f.targetPath)).toBe(false);
    }
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it.each(["absent", "row removed", "retired"] as const)(
  "refuses publication when the reused image receipt becomes %s",
  async (change) => {
    const f = fixture();
    await f.prepare();
    const receipt = path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite");
    const rename = fs.renameSync;
    let removed = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (String(to) !== f.targetPath) {
        return;
      }
      if (change === "absent") {
        fs.unlinkSync(receipt);
      } else {
        using db = new DatabaseSync(receipt);
        db.exec(
          change === "retired"
            ? "UPDATE prepared_postgres_recovery SET retired = 1"
            : "DELETE FROM prepared_postgres_recovery",
        );
      }
      removed = true;
    });
    await expect(f.publish()).rejects.toThrow(/receipt|capture/u);
    expect(removed).toBe(true);
    expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(false);
    expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "reports an online clone failure before shutdown after cleanup, created=%s",
  async (created) => {
    const f = fixture();
    const copy = vi.mocked(backup.clonePostgresUpgrade).getMockImplementation()!;
    const error = new Error("online clone unavailable");
    vi.mocked(backup.clonePostgresUpgrade).mockImplementationOnce(async (...args) => {
      if (created) {
        const result = await copy(...args);
        args[5]?.(result);
      }
      throw error;
    });
    await expect(f.prepare()).rejects.toBe(error);
    expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(created ? 1 : 0);
    expect(fs.existsSync(f.targetPath)).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(false);
    expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(1);
  },
);

it("retains failed online clone evidence when retirement is uncertain", async () => {
  const f = fixture();
  const copy = vi.mocked(backup.clonePostgresUpgrade).getMockImplementation()!;
  vi.mocked(backup.clonePostgresUpgrade).mockImplementationOnce(async (...args) => {
    const result = await copy(...args);
    args[5]?.(result);
    throw new Error("online clone unavailable");
  });
  vi.mocked(backup.retirePostgresUpgrade).mockRejectedValueOnce(new Error("retirement unknown"));
  await expect(f.prepare()).rejects.toThrow("retirement unknown");
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  expect(fs.readdirSync(root).filter((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))).toHaveLength(
    1,
  );
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("preserves cancellation during an online clone failure", async () => {
  const f = fixture();
  const controller = new AbortController();
  vi.mocked(backup.clonePostgresUpgrade).mockImplementationOnce(async () => {
    controller.abort(new Error("cancelled online clone"));
    throw new Error("online clone unavailable");
  });
  await expect(
    preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath], signal: controller.signal }),
  ).rejects.toThrow("cancelled online clone");
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it.each([false, true])(
  "performs only the necessary standalone full-image scan, metadata=%s",
  async (refreshMetadata) => {
    const f = fixture();
    const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
    vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => ({
      ...(await scan(...args)),
      refreshMetadata,
    }));
    await f.prepare();
    vi.mocked(backup.fingerprintPostgresBackup).mockClear();
    expect(await f.scope.run(f.reuse)).toBe(true);
    expect(backup.fingerprintPostgresBackup).toHaveBeenCalledTimes(1);
    expect(backup.refreshPostgresUpdateRecovery).toHaveBeenCalledTimes(refreshMetadata ? 1 : 0);
  },
);

it.each([true, false])(
  "rejects an unowned PostgreSQL target before publication (reuse=%s)",
  async (allowPreparedPostgres) => {
    const f = fixture();
    await f.prepare();
    const source = fingerprint(f.sourcePath);
    const copying = vi.mocked(backup.clonePostgresUpgrade);
    copying.mockClear();
    const scope = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent() {},
      assertDatabaseAccess() {
        throw new Error("target custody denied");
      },
    });
    await expect(
      scope.run(() =>
        publishStateUpgradeRestore(
          {
            file: path.join(f.root, "release", ".restore"),
            stateDir: f.root,
            runId: f.runId,
            generation: "candidate",
            existing: undefined,
          },
          {
            targets: [{ path: f.sourcePath, engine: "postgres" }],
            config: f.config,
            allowPreparedPostgres,
          },
        ),
      ),
    ).rejects.toThrow("target custody denied");
    expect(copying).not.toHaveBeenCalled();
    expect(fs.existsSync(f.targetPath)).toBe(false);
    expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
    expect(fingerprint(f.sourcePath)).toBe(source);
  },
);

it("cancels metadata refresh when the maintenance custody signal is lost", async () => {
  const f = fixture();
  const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => ({
    ...(await scan(...args)),
    refreshMetadata: true,
  }));
  await f.prepare();
  const custody = new AbortController();
  const options = {
    schemaMaintenance: true as const,
    signal: custody.signal,
    assertOwnerCurrent() {
      custody.signal.throwIfAborted();
    },
    assertDatabaseAccess(file: string) {
      if (file !== f.sourcePath) {
        throw new Error("target custody denied");
      }
    },
  };
  const scope = createOpenClawDatabaseMaintenanceScope(options);
  let committed = false;
  let suppliedSignal: unknown;
  vi.mocked(backup.refreshPostgresUpdateRecovery).mockImplementation(async (...args) => {
    const values: unknown[] = args;
    suppliedSignal = values[5];
    custody.abort(new Error("custody lost during scan"));
    if (suppliedSignal instanceof AbortSignal) {
      suppliedSignal.throwIfAborted();
    }
    committed = true;
    return fingerprint(args[1]);
  });
  await expect(scope.run(f.reuse)).rejects.toThrow("custody lost during scan");
  expect(suppliedSignal).toBe(custody.signal);
  expect(committed).toBe(false);
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("records the creating database identity for a replaced fresh publication", async () => {
  const f = fixture();
  await f.prepare();
  const changedIdentity = "b".repeat(64);
  const clone = vi.mocked(backup.clonePostgresUpgrade).getMockImplementation()!;
  vi.mocked(backup.clonePostgresUpgrade).mockImplementation(async (...args) => ({
    ...(await clone(...args)),
    databaseIdentity: changedIdentity,
  }));
  writeValue(f.sourcePath, "first-fresh-copy");
  const rename = fs.renameSync;
  const manifest = path.join(f.root, "release", ".restore");
  const failPublish = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === manifest) {
      throw new Error("manifest publication interrupted");
    }
    return rename(from, to);
  });
  await expect(f.publish()).rejects.toThrow("manifest publication interrupted");
  failPublish.mockRestore();
  const firstImageHash = fingerprint(f.targetPath);
  writeValue(f.sourcePath, "last-acknowledged-write");
  await f.publish();
  const retained = path.join(
    f.root,
    "release",
    ".postgres-recovery",
    `retained-${firstImageHash}.sqlite`,
  );
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledWith(
    retained,
    f.config,
    expect.any(Array),
    changedIdentity,
    undefined,
    { run_id: f.runId, anchor_sha256: firstImageHash },
  );
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  expect(fs.existsSync(manifest)).toBe(true);
});

it.each(["absent", "unreadable"] as const)(
  "review-10 preserves an unknown old preimage when recovery accounting is %s",
  async (receipt) => {
    const f = fixture();
    const privateReceiptFile = path.join(
      f.root,
      "release",
      ".postgres-recovery",
      "receipts.sqlite",
    );
    let originalReceipt: Buffer | undefined;
    if (receipt === "unreadable") {
      await f.prepare();
      originalReceipt = fs.readFileSync(privateReceiptFile);
      fs.writeFileSync(privateReceiptFile, "not sqlite");
    }
    fs.writeFileSync(f.targetPath, "unknown previous anchor");
    const old = fs.readFileSync(f.targetPath);
    const inspect = vi.spyOn(imageInspection, "readBackupEngineImage").mockImplementation(() => {
      throw new Error("old image is unreadable");
    });
    if (originalReceipt) {
      const sourceBefore = fingerprint(f.sourcePath);
      await expect(f.publish(false)).rejects.toThrow("file is not a database");
      expect(fs.readFileSync(f.targetPath)).toEqual(old);
      expect(fingerprint(f.sourcePath)).toBe(sourceBefore);
      expect(fs.readFileSync(privateReceiptFile, "utf8")).toBe("not sqlite");
      expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
      expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(1);
      expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
      fs.writeFileSync(privateReceiptFile, originalReceipt);
    }
    await expect(f.publish(false)).resolves.toBeUndefined();
    expect(inspect).not.toHaveBeenCalled();
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
    expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
    const root = path.join(f.root, "release", ".postgres-recovery");
    const kept = path.join(
      root,
      `unidentified-${createHash("sha256").update(old).digest("hex")}.sqlite`,
    );
    expect(fs.readFileSync(kept)).toEqual(old);
  },
);

it("review-10 narrows prospective entries under the manifest owner after agent custody closes", async () => {
  const f = fixture("agents/main/agent/openclaw-agent.sqlite");
  const future = path.join(f.root, "unused.json");
  const parent = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent() {},
    assertDatabaseAccess() {
      throw new Error("parent does not own agent");
    },
  });
  await parent.run(async () => {
    const child = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent() {},
      assertDatabaseAccess(file) {
        if (file !== f.sourcePath) {
          throw new Error("wrong agent");
        }
      },
    });
    const complete = await child.run(() =>
      publishStateUpgradeRestore(
        {
          file: path.join(f.root, "release", ".restore"),
          stateDir: f.root,
          runId: f.runId,
          generation: "candidate",
          existing: undefined,
        },
        {
          targets: [
            { path: f.sourcePath, engine: "postgres" },
            { path: future, engine: "file" },
          ],
          config: f.config,
          assertManifestOwnerCurrent: () => parent.assertOwnerCurrent(),
        },
      ),
    );
    await child.close();
    expect(complete).toBeTypeOf("function");
    expect(() => complete?.()).not.toThrow();
    const manifest = JSON.parse(fs.readFileSync(path.join(f.root, "release", ".restore"), "utf8"));
    expect(manifest.files.some((entry: { live: string }) => entry.live === future)).toBe(false);
    expect(manifest.files).toContainEqual({ live: f.sourcePath, preimage: f.targetPath });
  });
  await parent.close();
});

it.each(["owner", "deadline"] as const)(
  "review-10 stops retirement between images after %s loss",
  async (loss) => {
    const f = fixture();
    const second = path.join(f.root, "second.sqlite");
    writeValue(second, "second");
    await preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath, second] });
    const controller = new AbortController();
    let lost = false;
    vi.mocked(backup.retirePostgresUpgrade).mockImplementationOnce(async () => {
      lost = true;
      controller.abort(new Error("deadline expired"));
    });
    await expect(
      discardPreparedPostgresRecovery({
        ...f,
        ...(loss === "deadline"
          ? { signal: controller.signal }
          : {
              assertCurrent() {
                if (lost) {
                  throw new Error("owner lost");
                }
              },
            }),
      }),
    ).rejects.toThrow(loss === "deadline" ? "deadline expired" : "owner lost");
    expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
    const root = path.join(f.root, "release", ".postgres-recovery");
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
    expect(
      db.prepare("SELECT retired FROM prepared_postgres_recovery ORDER BY rowid").all(),
    ).toEqual([{ retired: 1 }, { retired: 0 }]);
    expect(fs.readdirSync(root).filter((name) => name.endsWith(".sqlite"))).toHaveLength(3);
  },
);

it("review-10 looks up one target receipt through its primary key during reuse", async () => {
  const f = fixture();
  await f.prepare();
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare");
  await expect(f.scope.run(f.reuse)).resolves.toBe(true);
  const queries = spy.mock.calls.map(([sql]) => sql);
  spy.mockRestore();
  const reads = queries.filter((sql) => /SELECT \* FROM prepared_postgres_recovery/iu.test(sql));
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatch(/WHERE source_path\s*=\s*\?/iu);
});

it("review-10 retains a completed fresh clone when custody is lost before rename", async () => {
  const f = fixture();
  await f.prepare();
  writeValue(f.sourcePath, "after");
  let lost = false;
  const scope = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent() {
      if (lost) {
        throw new Error("owner lost");
      }
    },
    assertDatabaseAccess(file) {
      if (file !== f.sourcePath) {
        throw new Error("wrong source");
      }
    },
  });
  const original = vi.mocked(backup.clonePostgresUpgrade).getMockImplementation()!;
  vi.mocked(backup.clonePostgresUpgrade).mockImplementation(async (...args) => {
    const result = await original(...args);
    lost = true;
    return result;
  });
  await expect(
    scope.run(() =>
      publishStateUpgradeRestore(
        {
          file: path.join(f.root, "release", ".restore"),
          stateDir: f.root,
          runId: f.runId,
          generation: "candidate",
          existing: undefined,
        },
        { targets: [{ path: f.sourcePath, engine: "postgres" }], config: f.config },
      ),
    ),
  ).rejects.toThrow("owner lost");
  const root = path.join(f.root, "release", ".postgres-recovery");
  const retained = fs
    .readdirSync(root)
    .filter((name) => /^retained-[a-f0-9]{64}\.sqlite$/u.test(name));
  expect(retained).toHaveLength(1);
  expect(fingerprint(path.join(root, retained[0]!))).toBe(fingerprint(f.sourcePath));
  using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
  expect(
    db
      .prepare("SELECT source_path, database_identity, retired FROM replaced_postgres_recovery")
      .all(),
  ).toEqual([{ source_path: f.sourcePath, database_identity: "a".repeat(64), retired: 0 }]);
  expect(fs.existsSync(f.targetPath)).toBe(false);
});

it("review-10 reuses shared state before agent admission changes its rows", async () => {
  const f = fixture("state/openclaw.sqlite");
  const agent = path.join(f.root, "agents/main/agent/openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  writeValue(agent, "agent-before");
  await preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath, agent] });
  const stateDigest = fingerprint(f.sourcePath);
  let agentAdmissions = 0;
  await f.scope.run(() =>
    publishStateUpgradeRestore(
      {
        file: path.join(f.root, "release", ".restore"),
        stateDir: f.root,
        runId: f.runId,
        generation: "candidate",
        existing: undefined,
      },
      {
        targets: [
          { path: f.sourcePath, engine: "postgres" },
          { path: agent, engine: "postgres" },
        ],
        config: f.config,
        allowPreparedPostgres: true,
        assertManifestOwnerCurrent: () => f.scope.assertOwnerCurrent(),
        async withPostgresTargetCustody(sourcePath, run) {
          if (sourcePath === f.sourcePath) {
            return run();
          }
          agentAdmissions++;
          expect(fingerprint(f.targetPath)).toBe(stateDigest);
          writeValue(f.sourcePath, "agent-maintenance-lease");
          const child = createOpenClawDatabaseMaintenanceScope({
            schemaMaintenance: true,
            assertOwnerCurrent() {},
            assertDatabaseAccess(file) {
              if (file !== agent) {
                throw new Error("not this agent");
              }
            },
          });
          try {
            await child.run(run);
          } finally {
            await child.close();
          }
        },
      },
    ),
  );
  expect(agentAdmissions).toBe(1);
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
  expect(fingerprint(f.targetPath)).toBe(stateDigest);
  expect(fingerprint(`${agent}.pre-candidate`)).toBe(fingerprint(agent));
});

it("review-10 refuses manifest narrowing after its owner is lost", async () => {
  const f = fixture();
  const future = path.join(f.root, "prospective.json");
  let lost = false;
  const complete = await f.scope.run(() =>
    publishStateUpgradeRestore(
      {
        file: path.join(f.root, "release", ".restore"),
        stateDir: f.root,
        runId: f.runId,
        generation: "candidate",
        existing: undefined,
      },
      {
        targets: [
          { path: f.sourcePath, engine: "postgres" },
          { path: future, engine: "file" },
        ],
        config: f.config,
        assertManifestOwnerCurrent() {
          if (lost) {
            throw new Error("manifest owner lost");
          }
        },
      },
    ),
  );
  const before = fs.readFileSync(path.join(f.root, "release", ".restore"));
  lost = true;
  expect(() => complete?.()).toThrow("manifest owner lost");
  expect(fs.readFileSync(path.join(f.root, "release", ".restore"))).toEqual(before);
});

it("preserves a dangling previous recovery reference before refusing replacement", async () => {
  const f = fixture();
  const missing = path.join(f.root, "unavailable-old-image");
  fs.symlinkSync(missing, f.targetPath);
  await expect(f.publish(false)).rejects.toThrow(/invalid|inspection/u);
  expect(fs.lstatSync(f.targetPath).isSymbolicLink()).toBe(true);
  expect(fs.readlinkSync(f.targetPath)).toBe(missing);
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
});

it("durably creates the private recovery directory before replacing an unknown image", async () => {
  const f = fixture();
  fs.writeFileSync(f.targetPath, "old recovery reference");
  const sync = vi
    .spyOn(durability, "ensureDurableDirectory")
    .mockRejectedValueOnce(new Error("parent sync unavailable"));
  await expect(f.publish(false)).rejects.toThrow("parent sync unavailable");
  expect(sync).toHaveBeenCalledOnce();
  expect(fs.readFileSync(f.targetPath, "utf8")).toBe("old recovery reference");
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
});

it.each(["missing", "changed", "unrecorded"] as const)(
  "retains a replacement-only image when the final publication is %s",
  async (disposition) => {
    const f = fixture();
    await f.prepare();
    const root = path.join(f.root, "release", ".postgres-recovery");
    {
      using db = new DatabaseSync(path.join(root, "receipts.sqlite"));
      const row = db.prepare("SELECT anchor_name FROM prepared_postgres_recovery").get()!;
      fs.unlinkSync(path.join(root, String(row.anchor_name)));
      db.exec("DELETE FROM prepared_postgres_recovery");
    }
    const previous = path.join(f.root, "completed-old-clone.sqlite");
    fs.copyFileSync(f.sourcePath, previous);
    await retainPreparedPostgresRecoveryImage({
      ...f,
      anchorPath: previous,
      publication: {
        sourcePath: f.sourcePath,
        databaseIdentity: "a".repeat(64),
      },
    });
    fs.copyFileSync(f.sourcePath, f.targetPath);
    if (disposition !== "unrecorded") {
      await recordPreparedPostgresRecoveryPublication({
        ...f,
        preimage: f.targetPath,
        reused: false,
        databaseIdentity: "a".repeat(64),
      });
      using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
      expect(db.prepare("SELECT anchor_sha256 FROM published_postgres_recovery").get()).toEqual({
        anchor_sha256: fingerprint(f.targetPath),
      });
    }
    if (disposition === "missing") {
      fs.unlinkSync(f.targetPath);
    } else if (disposition === "changed") {
      writeValue(f.targetPath, "unrecorded-image");
    }
    fs.writeFileSync(
      path.join(f.root, "release", ".restore"),
      JSON.stringify({
        v: 1,
        runId: f.runId,
        files: [{ live: f.sourcePath, preimage: f.targetPath }],
      }),
    );
    const receipt = fingerprint(path.join(root, "receipts.sqlite"));
    await expect(
      discardPreparedPostgresRecovery({ ...f, requireRestoreManifest: true }),
    ).rejects.toThrow(/missing|unknown|independent|identity/u);
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
    expect(fingerprint(path.join(root, "receipts.sqlite"))).toBe(receipt);
    expect(fs.readdirSync(root).some((name) => name.startsWith("retained-"))).toBe(true);
  },
);

it("indexes surviving anchor digests once for a recaptured store inventory", async () => {
  const f = fixture();
  const sources = Array.from({ length: 8 }, (_, index) =>
    path.join(f.root, `store-${index}.sqlite`),
  );
  for (const source of sources) {
    writeValue(source, "before");
  }
  await preparePostgresRecovery({ ...f, sourcePaths: sources });
  const files = [];
  for (const source of sources) {
    writeValue(source, "after");
    const preimage = `${source}.pre-candidate`;
    fs.copyFileSync(source, preimage);
    await recordPreparedPostgresRecoveryPublication({
      ...f,
      sourcePath: source,
      preimage,
      reused: false,
      databaseIdentity: "a".repeat(64),
    });
    files.push({ live: source, preimage });
  }
  fs.writeFileSync(
    path.join(f.root, "release", ".restore"),
    JSON.stringify({ v: 1, runId: f.runId, files }),
  );
  const anchors = new Set(files.flatMap(({ live, preimage }) => [live, preimage]));
  const hashes = vi.spyOn(cryptoDigest, "sha256FileSync");
  await discardPreparedPostgresRecovery({ ...f, requireRestoreManifest: true });
  const anchorReads = hashes.mock.calls.filter(([file]) => anchors.has(file));
  expect(anchorReads.length).toBeLessThanOrEqual(sources.length * 6);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(sources.length);
});

it("retains a completed worker clone before reporting cancellation at result delivery", async () => {
  const f = fixture();
  await f.prepare();
  vi.mocked(backup.clonePostgresUpgrade).mockRestore();
  const config = {
    database: {
      ...f.config.database,
      postgres: { connection: "postgresql://localhost/cutover_test" },
    },
  };
  const controller = new AbortController();
  const scope = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    signal: controller.signal,
    assertOwnerCurrent() {
      controller.signal.throwIfAborted();
    },
    assertDatabaseAccess(file) {
      if (file !== f.sourcePath) {
        throw new Error("not owned");
      }
    },
  });
  let temporary = "";
  vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementationOnce(async (task) => {
    expect(task).toMatchObject({ operation: "clone-upgrade" });
    if (
      typeof task !== "object" ||
      !task ||
      !("params" in task) ||
      typeof task.params !== "object" ||
      !task.params ||
      !("anchorPath" in task.params) ||
      typeof task.params.anchorPath !== "string"
    ) {
      throw new Error("Missing clone destination");
    }
    temporary = task.params.anchorPath;
    fs.copyFileSync(f.sourcePath, temporary);
    const namespace = `restore_${randomUUID().replaceAll("-", "")}`;
    const databaseIdentity = "b".repeat(64);
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const digest = fingerprint(temporary);
    const name = `retained-${digest}.sqlite`;
    fs.copyFileSync(temporary, path.join(root, name));
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"));
    db.prepare(`INSERT INTO creating_postgres_recovery
      (kind, run_id, source_path, store_id, namespace, database_identity, anchor_name, anchor_sha256)
      VALUES ('startup', ?, ?, 'test-store', ?, ?, ?, ?)`).run(
      f.runId,
      f.sourcePath,
      namespace,
      databaseIdentity,
      name,
      digest,
    );
    controller.abort(new Error("cancelled after materialization"));
    return { namespace, databaseIdentity };
  });
  await expect(
    scope.run(() =>
      publishStateUpgradeRestore(
        {
          file: path.join(f.root, "release", ".restore"),
          stateDir: f.root,
          runId: f.runId,
          generation: "candidate",
          existing: undefined,
        },
        { targets: [{ path: f.sourcePath, engine: "postgres" }], config },
      ),
    ),
  ).rejects.toThrow("cancelled after materialization");
  const root = path.join(f.root, "release", ".postgres-recovery");
  using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
  expect(
    db
      .prepare("SELECT source_path, database_identity, retired FROM replaced_postgres_recovery")
      .all(),
  ).toEqual([{ source_path: f.sourcePath, database_identity: "b".repeat(64), retired: 0 }]);
  expect(fs.existsSync(f.targetPath)).toBe(false);
  expect(fs.existsSync(temporary)).toBe(false);
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
});

it.each([false, true])(
  "review-12 retains unidentified matching bytes, published=%s",
  async (published) => {
    const f = fixture();
    await f.prepare();
    if (published) {
      await f.scope.run(f.reuse);
      await recordPreparedPostgresRecoveryPublication({
        ...f,
        preimage: f.targetPath,
        reused: true,
      });
    }
    const old = path.join(f.root, "unidentified.sqlite");
    fs.copyFileSync(f.sourcePath, old);
    await expect(retainPreparedPostgresRecoveryImage({ ...f, anchorPath: old })).resolves.toBe(
      true,
    );
    const root = path.join(f.root, "release", ".postgres-recovery");
    const retained = path.join(root, `unidentified-${fingerprint(old)}.sqlite`);
    expect(fs.readFileSync(retained)).toEqual(fs.readFileSync(old));
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
    expect(db.prepare("SELECT * FROM replaced_postgres_recovery").all()).toEqual([]);
    await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow(
      /inspection|unknown|Incomplete/u,
    );
    expect(fs.existsSync(retained)).toBe(true);
  },
);

it("review-12 refuses conflicting identities for a retained anchor", async () => {
  const f = fixture();
  await f.prepare();
  const old = path.join(f.root, "retained-copy.sqlite");
  fs.copyFileSync(f.sourcePath, old);
  const publication = { sourcePath: f.sourcePath, databaseIdentity: "b".repeat(64) };
  await retainPreparedPostgresRecoveryImage({ ...f, anchorPath: old, publication });
  await expect(
    retainPreparedPostgresRecoveryImage({
      ...f,
      anchorPath: old,
      publication: { ...publication, databaseIdentity: "c".repeat(64) },
    }),
  ).rejects.toThrow(/receipt|identity|inspection/u);
  expect(fs.existsSync(old)).toBe(true);
});

it("review-12 verifies a matching survivor on the capture's creating database", async () => {
  const f = fixture();
  await f.prepare();
  await f.scope.run(f.reuse);
  await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
  fs.writeFileSync(
    path.join(f.root, "release", ".restore"),
    JSON.stringify({
      v: 1,
      runId: f.runId,
      files: [{ live: f.sourcePath, preimage: f.targetPath }],
    }),
  );
  const root = path.join(f.root, "release", ".postgres-recovery");
  {
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"));
    db.prepare("UPDATE published_postgres_recovery SET database_identity = ?").run("b".repeat(64));
  }
  const receipts = fingerprint(path.join(root, "receipts.sqlite"));
  vi.mocked(backup.readPostgresBackupFamily).mockImplementation(
    async (_anchor, _config, identity) => {
      if (identity === "a".repeat(64)) {
        throw new Error("capture database identity is unavailable");
      }
      return "state";
    },
  );
  await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow(
    "capture database identity is unavailable",
  );
  expect(fingerprint(path.join(root, "receipts.sqlite"))).toBe(receipts);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("review-12 retries retirement of a completed clone after optional scan failure", async () => {
  const f = fixture();
  const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => {
    if (args[3]) {
      throw new Error("optional image scan unavailable");
    }
    return scan(...args);
  });
  vi.mocked(backup.retirePostgresUpgrade).mockRejectedValueOnce(
    new Error("transient database outage"),
  );
  await expect(f.prepare()).rejects.toThrow("transient database outage");
  expect(await f.scope.run(f.reuse)).toBe(false);
  await expect(discardPreparedPostgresRecovery(f)).resolves.toBeUndefined();
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(2);
  expect(fs.existsSync(path.join(f.root, "release", ".postgres-recovery"))).toBe(false);
  expect(fs.existsSync(f.sourcePath)).toBe(true);
});

it("review-12 requires a durable parent before starting an online clone", async () => {
  const f = fixture();
  const sync = vi
    .spyOn(durability, "ensureDurableDirectory")
    .mockRejectedValueOnce(new Error("parent sync unavailable"));
  await expect(f.prepare()).rejects.toThrow("parent sync unavailable");
  expect(sync).toHaveBeenCalledOnce();
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
});

it("records an online clone before cancellation is delivered with the worker result", async () => {
  const f = fixture();
  vi.mocked(backup.clonePostgresUpgrade).mockRestore();
  const config = {
    database: {
      ...f.config.database,
      postgres: { connection: "postgresql://localhost/cutover_test" },
    },
  };
  const controller = new AbortController();
  vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementationOnce(async (task) => {
    const anchor = path.join(
      f.root,
      "release",
      ".postgres-recovery",
      `${createHash("sha256").update(f.sourcePath).digest("hex")}.sqlite`,
    );
    expect(task).toMatchObject({
      operation: "clone-upgrade",
      params: { sourcePath: f.sourcePath, anchorPath: anchor },
    });
    const result = copiedFixture(f.sourcePath, anchor, {
      releaseRoot: f.releaseRoot,
      runId: f.runId,
      kind: "prepared",
    });
    controller.abort(new Error("cancelled after online clone"));
    return result;
  });
  await expect(
    preparePostgresRecovery({
      ...f,
      config,
      sourcePaths: [f.sourcePath],
      signal: controller.signal,
    }),
  ).rejects.toThrow("cancelled after online clone");
  const root = path.join(f.root, "release", ".postgres-recovery");
  {
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
    expect(
      db
        .prepare(
          "SELECT database_identity, source_generation, image_generation, retired FROM prepared_postgres_recovery",
        )
        .all(),
    ).toEqual([
      {
        database_identity: "a".repeat(64),
        source_generation: null,
        image_generation: null,
        retired: 0,
      },
    ]);
  }
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  expect(await f.scope.run(f.reuse)).toBe(false);
  await discardPreparedPostgresRecovery(f);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(root)).toBe(false);
});

it.each([false, true])(
  "review-13 stops an existing publication retry when its required image is missing, unknown=%s",
  async (unknown) => {
    const f = fixture();
    await f.prepare();
    await f.scope.run(f.reuse);
    await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
    const file = path.join(f.root, "release", ".restore");
    const existing = {
      v: 1 as const,
      runId: f.runId,
      files: [
        { live: f.sourcePath, preimage: f.targetPath },
        ...["-wal", "-shm", "-journal", ".seal"].map((suffix) => ({
          live: f.sourcePath + suffix,
          preimage: null,
        })),
      ],
    };
    fs.writeFileSync(file, JSON.stringify(existing));
    if (unknown) {
      fs.writeFileSync(
        path.join(f.root, "release", ".postgres-recovery", "unclaimed.sqlite"),
        "unknown evidence",
      );
    }
    vi.mocked(backup.readPostgresBackupFamily).mockRejectedValue(
      new Error("selected rollback namespace is absent"),
    );
    await expect(
      f.scope.run(() =>
        publishStateUpgradeRestore(
          { file, stateDir: f.root, runId: f.runId, generation: "candidate", existing },
          {
            targets: [{ path: f.sourcePath, engine: "postgres" }],
            config: f.config,
            allowPreparedPostgres: true,
          },
        ),
      ),
    ).rejects.toThrow("selected rollback namespace is absent");
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
    expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(1);
  },
);

it("review-13 never retires through a changed private clone anchor", async () => {
  const f = fixture();
  const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
  vi.mocked(backup.fingerprintPostgresUpdate).mockImplementation(async (...args) => {
    if (args[3]) {
      writeValue(args[0], "different-recovery-image");
    }
    return scan(...args);
  });
  await expect(f.prepare()).rejects.toThrow(/changed|inspection/u);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  const root = path.join(f.root, "release", ".postgres-recovery");
  expect(fs.readdirSync(root).filter((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))).toHaveLength(
    1,
  );
  using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
  expect(db.prepare("SELECT retired FROM prepared_postgres_recovery").all()).toEqual([
    { retired: 0 },
  ]);
});

it.each([false, true])(
  "review-13 keeps unknown and known identical anchors separate, knownFirst=%s",
  async (knownFirst) => {
    const f = fixture();
    await f.prepare();
    const old = path.join(f.root, "old-image.sqlite");
    fs.copyFileSync(f.sourcePath, old);
    const known = () =>
      retainPreparedPostgresRecoveryImage({
        ...f,
        anchorPath: old,
        publication: { sourcePath: f.sourcePath, databaseIdentity: "b".repeat(64) },
      });
    const unknown = () => retainPreparedPostgresRecoveryImage({ ...f, anchorPath: old });
    await (knownFirst ? known() : unknown());
    await (knownFirst ? unknown() : known());
    const root = path.join(f.root, "release", ".postgres-recovery");
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
    const knownName = db
      .prepare("SELECT anchor_name FROM replaced_postgres_recovery")
      .get()?.anchor_name;
    expect(knownName).toEqual(expect.any(String));
    const anchors = fs
      .readdirSync(root)
      .filter(
        (name) =>
          name !== "receipts.sqlite" && fingerprint(path.join(root, name)) === fingerprint(old),
      );
    expect(anchors.filter((name) => name !== knownName)).toHaveLength(2);
    await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow(/Incomplete|inspection/u);
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it("review-13 initializes cleanup accounting for a fallback clone without online preparation", async () => {
  const f = fixture();
  const old = path.join(f.root, "completed-fallback.sqlite");
  fs.copyFileSync(f.sourcePath, old);
  await retainPreparedPostgresRecoveryImage({
    ...f,
    anchorPath: old,
    publication: { sourcePath: f.sourcePath, databaseIdentity: "b".repeat(64) },
  });
  const root = path.join(f.root, "release", ".postgres-recovery");
  using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
  expect(
    db
      .prepare("SELECT source_path, database_identity, retired FROM replaced_postgres_recovery")
      .all(),
  ).toEqual([{ source_path: f.sourcePath, database_identity: "b".repeat(64), retired: 0 }]);
});

it("review-13 refuses new retirement when cancellation arrives during anchor verification", async () => {
  const f = fixture();
  await f.prepare();
  const controller = new AbortController();
  const root = path.join(f.root, "release", ".postgres-recovery");
  const readDigest = cryptoDigest.sha256FileSync;
  vi.spyOn(cryptoDigest, "sha256FileSync").mockImplementation((file) => {
    const result = readDigest(file);
    if (path.dirname(file) === root && path.basename(file) !== "receipts.sqlite") {
      controller.abort(new Error("deadline expired while checking anchor"));
    }
    return result;
  });
  await expect(
    discardPreparedPostgresRecovery({ ...f, signal: controller.signal }),
  ).rejects.toThrow("deadline expired while checking anchor");
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
  expect(db.prepare("SELECT retired FROM prepared_postgres_recovery").all()).toEqual([
    { retired: 0 },
  ]);
});

it("review-13 preserves an unaccounted clone instead of guessing its retirement identity", async () => {
  const f = fixture();
  vi.mocked(backup.clonePostgresUpgrade).mockImplementationOnce(async (source, target) => {
    fs.copyFileSync(source, target);
    throw new Error("unknown clone completion");
  });
  await expect(f.prepare()).rejects.toThrow(/unrecorded|inspection/u);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  const root = path.join(f.root, "release", ".postgres-recovery");
  expect(fs.readdirSync(root).filter((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))).toHaveLength(
    1,
  );
});

it.each(["capture", "replacement"] as const)(
  "review-14 verifies retired %s anchors before any further retirement",
  async (kind) => {
    const f = fixture();
    const second = path.join(f.root, "second.sqlite");
    writeValue(second, "second-store");
    await preparePostgresRecovery({ ...f, sourcePaths: [f.sourcePath, second] });
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    let name: string;
    if (kind === "replacement") {
      await f.scope.run(f.reuse);
      await recordPreparedPostgresRecoveryPublication({
        ...f,
        preimage: f.targetPath,
        reused: true,
      });
      fs.writeFileSync(
        path.join(f.root, "release", ".restore"),
        JSON.stringify({
          v: 1,
          runId: f.runId,
          files: [{ live: f.sourcePath, preimage: f.targetPath }],
        }),
      );
      const old = path.join(f.root, "old.sqlite");
      writeValue(old, "old-image");
      await retainPreparedPostgresRecoveryImage({
        ...f,
        anchorPath: old,
        publication: { sourcePath: f.sourcePath, databaseIdentity: "a".repeat(64) },
      });
      using db = new DatabaseSync(path.join(root, "receipts.sqlite"));
      name = db.prepare("SELECT anchor_name FROM replaced_postgres_recovery").get()!
        .anchor_name as string;
      db.exec("UPDATE replaced_postgres_recovery SET retired = 1");
    } else {
      using db = new DatabaseSync(path.join(root, "receipts.sqlite"));
      name = db
        .prepare("SELECT anchor_name FROM prepared_postgres_recovery WHERE source_path = ?")
        .get(f.sourcePath)!.anchor_name as string;
      db.prepare("UPDATE prepared_postgres_recovery SET retired = 1 WHERE source_path = ?").run(
        f.sourcePath,
      );
    }
    const anchor = path.join(root, name);
    const original = fs.readFileSync(anchor);
    const receipt = path.join(root, "receipts.sqlite");
    const receiptHash = fingerprint(receipt);
    for (const change of ["bytes", "directory", "symlink"] as const) {
      fs.rmSync(anchor, { recursive: true });
      if (change === "bytes") {
        fs.writeFileSync(anchor, "unidentified recovery reference");
      } else if (change === "directory") {
        fs.mkdirSync(anchor);
        fs.writeFileSync(path.join(anchor, "evidence"), "keep me");
      } else {
        const independent = path.join(f.root, "independent.sqlite");
        fs.writeFileSync(independent, original);
        fs.symlinkSync(independent, anchor);
      }
      await expect(discardPreparedPostgresRecovery(f)).rejects.toThrow(/changed|inspection/u);
      expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
      expect(fingerprint(receipt)).toBe(receiptHash);
      if (change === "bytes") {
        expect(fs.readFileSync(anchor, "utf8")).toBe("unidentified recovery reference");
      } else if (change === "directory") {
        expect(fs.readFileSync(path.join(anchor, "evidence"), "utf8")).toBe("keep me");
      } else {
        expect(fs.lstatSync(anchor).isSymbolicLink()).toBe(true);
      }
    }
    fs.unlinkSync(anchor);
    await discardPreparedPostgresRecovery(f);
    expect(backup.retirePostgresUpgrade).toHaveBeenCalledOnce();
    expect(fs.existsSync(root)).toBe(false);
  },
);

it.each(["before clone", "before retirement"] as const)(
  "review-15 rechecks projected ownership %s without requiring an aborted signal",
  async (phase) => {
    const f = fixture();
    const second = path.join(f.root, "second.sqlite");
    writeValue(second, "second-store");
    const lost = new Error("capture owner projection lost");
    let revoked = false;
    const controller = new AbortController();
    const scan = vi.mocked(backup.fingerprintPostgresUpdate).getMockImplementation()!;
    if (phase === "before clone") {
      vi.mocked(backup.fingerprintPostgresUpdate).mockImplementationOnce(async (...args) => {
        const result = await scan(...args);
        revoked = true;
        return result;
      });
    } else {
      vi.mocked(backup.clonePostgresUpgrade).mockImplementationOnce(async (...args) => {
        const result = copiedFixture(args[0], args[1], args[6]);
        writeValue(args[0], "changed while capture ran");
        revoked = true;
        return result;
      });
    }
    const params = {
      ...f,
      sourcePaths: [f.sourcePath, second],
      signal: controller.signal,
      assertCurrent() {
        if (revoked) {
          throw lost;
        }
      },
    };
    await expect(preparePostgresRecovery(params)).rejects.toBe(lost);
    expect(controller.signal.aborted).toBe(false);
    expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(phase === "before clone" ? 0 : 1);
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
    expect(fs.existsSync(f.targetPath)).toBe(false);
    if (phase === "before retirement") {
      const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
      using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
      expect(db.prepare("SELECT retired FROM prepared_postgres_recovery").all()).toEqual([
        { retired: 0 },
      ]);
    }
  },
);

it("review-15 propagates a persistent online copy refusal before shutdown", async () => {
  const f = fixture();
  const refused = new Error("permission denied for schema creation");
  vi.mocked(backup.clonePostgresUpgrade).mockRejectedValueOnce(refused);
  await expect(f.prepare()).rejects.toBe(refused);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  expect(fs.existsSync(f.targetPath)).toBe(false);
  expect(fs.existsSync(path.join(path.dirname(f.releaseRoot), ".restore"))).toBe(false);
});

it("review-15 does not acknowledge a known replacement whose receipt insert failed", async () => {
  const f = fixture();
  await f.prepare();
  const old = path.join(f.root, "old-publication.sqlite");
  writeValue(old, "known completed clone");
  const expected = fingerprint(old);
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const receipt = path.join(root, "receipts.sqlite");
  {
    using db = new DatabaseSync(receipt);
    db.exec(
      "CREATE TRIGGER refuse_replacement BEFORE INSERT ON replaced_postgres_recovery BEGIN SELECT RAISE(ABORT, 'replacement receipt unavailable'); END",
    );
  }
  const params = {
    ...f,
    anchorPath: old,
    publication: { sourcePath: f.sourcePath, databaseIdentity: "b".repeat(64) },
  };
  await expect(retainPreparedPostgresRecoveryImage(params)).rejects.toThrow(
    "replacement receipt unavailable",
  );
  expect(fingerprint(old)).toBe(expected);
  expect(fingerprint(path.join(root, "retained-" + expected + ".sqlite"))).toBe(expected);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  {
    using db = new DatabaseSync(receipt);
    expect(db.prepare("SELECT * FROM replaced_postgres_recovery").all()).toEqual([]);
    db.exec("DROP TRIGGER refuse_replacement");
  }
  await expect(retainPreparedPostgresRecoveryImage(params)).resolves.toBe(true);
  using db = new DatabaseSync(receipt, { readOnly: true });
  expect(
    db.prepare("SELECT source_path, database_identity FROM replaced_postgres_recovery").all(),
  ).toEqual([{ source_path: f.sourcePath, database_identity: "b".repeat(64) }]);
});

it("review-15 records a fresh unprepared publication before a later store fails", async () => {
  const f = fixture();
  const second = path.join(f.root, "second.sqlite");
  writeValue(second, "second-store");
  f.ownedPaths.add(second);
  const copy = vi.mocked(backup.clonePostgresUpgrade).getMockImplementation()!;
  const copyError = new Error("second copy refused");
  let failSecond = true;
  vi.mocked(backup.clonePostgresUpgrade).mockImplementation(async (...args) => {
    if (args[0] === second && failSecond) {
      throw copyError;
    }
    return copy(...args);
  });
  const publish = () =>
    f.scope.run(() =>
      publishStateUpgradeRestore(
        {
          file: path.join(f.root, "release", ".restore"),
          stateDir: f.root,
          runId: f.runId,
          generation: "candidate",
          existing: undefined,
        },
        {
          targets: [
            { path: f.sourcePath, engine: "postgres" },
            { path: second, engine: "postgres" },
          ],
          config: f.config,
          allowPreparedPostgres: false,
        },
      ),
    );
  await expect(publish()).rejects.toBe(copyError);
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const receipt = path.join(root, "receipts.sqlite");
  expect(fs.existsSync(receipt)).toBe(true);
  {
    using db = new DatabaseSync(receipt, { readOnly: true });
    expect(
      db
        .prepare(
          "SELECT source_path, database_identity, anchor_path FROM published_postgres_recovery",
        )
        .all(),
    ).toEqual([
      { source_path: f.sourcePath, database_identity: "a".repeat(64), anchor_path: f.targetPath },
    ]);
  }
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
  writeValue(f.sourcePath, "new acknowledged write");
  failSecond = false;
  await publish();
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  expect(fs.existsSync(root)).toBe(false);
});

it("review-15 propagates storage failure while inspecting the surviving preimage", async () => {
  const f = fixture();
  await f.prepare();
  await f.scope.run(f.reuse);
  await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
  fs.writeFileSync(
    path.join(f.root, "release", ".restore"),
    JSON.stringify({
      v: 1,
      runId: f.runId,
      files: [{ live: f.sourcePath, preimage: f.targetPath }],
    }),
  );
  const error = Object.assign(new Error("preimage read failed"), { code: "EIO" });
  const read = cryptoDigest.sha256FileSync;
  vi.spyOn(cryptoDigest, "sha256FileSync").mockImplementation((file) => {
    if (file === f.targetPath) {
      throw error;
    }
    return read(file);
  });
  await expect(
    discardPreparedPostgresRecovery({ ...f, requireRestoreManifest: true }),
  ).rejects.toMatchObject({ cause: error });
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("review-15 cancels replaced-image lookup instead of claiming unknown provenance", async () => {
  const f = fixture();
  await f.prepare();
  await f.scope.run(f.reuse);
  await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
  const controller = new AbortController();
  const cancelled = new Error("replacement lookup custody cancelled");
  vi.mocked(backup.readPostgresBackupFamily).mockImplementationOnce(async () => {
    controller.abort(cancelled);
    throw new Error("database lookup stopped");
  });
  const params = { ...f, anchorPath: f.targetPath, signal: controller.signal };
  await expect(retainPreparedPostgresRecoveryImage(params)).rejects.toBe(cancelled);
  expect(backup.readPostgresBackupFamily).toHaveBeenCalledExactlyOnceWith(
    f.targetPath,
    f.config,
    "a".repeat(64),
    controller.signal,
  );
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  expect(fs.readdirSync(root).some((name) => name.startsWith("unidentified-"))).toBe(false);
  expect(fs.existsSync(f.targetPath)).toBe(true);
});

it("review-16 refuses fresh manifest publication until its creating identity is recorded", async () => {
  const f = fixture();
  await f.prepare();
  writeValue(f.sourcePath, "last acknowledged write");
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const receipt = path.join(root, "receipts.sqlite");
  {
    using db = new DatabaseSync(receipt);
    db.exec(`CREATE TRIGGER reject_fresh_publication BEFORE INSERT ON published_postgres_recovery
      BEGIN SELECT RAISE(ABORT, 'fresh publication accounting unavailable'); END`);
  }
  await expect(f.publish()).rejects.toThrow("fresh publication accounting unavailable");
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(false);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  {
    using db = new DatabaseSync(receipt);
    expect(db.prepare("SELECT * FROM published_postgres_recovery").all()).toEqual([]);
    expect(
      db
        .prepare("SELECT source_path, database_identity, retired FROM replaced_postgres_recovery")
        .all(),
    ).toEqual([{ source_path: f.sourcePath, database_identity: "a".repeat(64), retired: 0 }]);
    db.exec("DROP TRIGGER reject_fresh_publication");
  }
  await f.publish();
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(true);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it.each(["receipt I/O", "database lookup"] as const)(
  "review-16 preserves known publication provenance after %s failure",
  async (failure) => {
    const f = fixture();
    await f.prepare();
    await f.scope.run(f.reuse);
    await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const receipt = path.join(root, "receipts.sqlite");
    const original = fingerprint(receipt);
    const expected = fingerprint(f.targetPath);
    const error = Object.assign(new Error("publication provenance unavailable"), { code: "EIO" });
    if (failure === "receipt I/O") {
      const open = nodeSqlite.openNodeSqliteDatabase;
      vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation((file, options) => {
        if (file === receipt) {
          throw error;
        }
        return open(file, options);
      });
    } else {
      vi.mocked(backup.readPostgresBackupFamily).mockRejectedValueOnce(error);
    }
    await expect(
      retainPreparedPostgresRecoveryImage({
        ...f,
        anchorPath: f.targetPath,
      }),
    ).rejects.toBe(error);
    expect(fingerprint(receipt)).toBe(original);
    expect(fingerprint(f.targetPath)).toBe(expected);
    expect(
      fs.readdirSync(root).filter((name) => /^(?:unidentified|retained)-/u.test(name)),
    ).toEqual([]);
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it("review-16 startup publication refuses reuse after an uninitialized family becomes SQLite", async () => {
  const f = fixture();
  await f.prepare();
  await f.scope.run(() =>
    publishStateUpgradeRestore(
      {
        file: path.join(f.root, "release", ".restore"),
        stateDir: f.root,
        runId: f.runId,
        generation: "candidate",
        existing: undefined,
      },
      {
        targets: [{ path: f.sourcePath, engine: "postgres" }],
        allowPreparedPostgres: true,
        config: { database: { engine: "postgres", families: { workboard: { engine: "sqlite" } } } },
      },
    ),
  );
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(2);
  expect(backup.refreshPostgresUpdateRecovery).not.toHaveBeenCalled();
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  expect(fs.existsSync(path.join(f.root, "release", ".restore"))).toBe(true);
});

it("review-17 preserves a known publication when receipt lookup reports an I/O error", async () => {
  const f = fixture();
  await f.prepare();
  await f.scope.run(f.reuse);
  await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const receipt = path.join(root, "receipts.sqlite");
  const before = fingerprint(receipt);
  const failure = Object.assign(new Error("receipt lookup unavailable"), { code: "EIO" });
  const exists = fs.existsSync;
  const stat = fs.lstatSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) =>
    file === receipt ? false : exists(file),
  );
  vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
    if (args[0] === receipt) {
      throw failure;
    }
    return Reflect.apply(stat, fs, args);
  });
  await expect(
    retainPreparedPostgresRecoveryImage({ ...f, anchorPath: f.targetPath }),
  ).rejects.toBe(failure);
  expect(fingerprint(receipt)).toBe(before);
  expect(fs.readdirSync(root).some((name) => /^(?:retained|unidentified)-/u.test(name))).toBe(
    false,
  );
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it.each(["inner", "configured"] as const)(
  "review-17 does not report %s cleanup success after a recovery-directory I/O error",
  async (entrypoint) => {
    const f = fixture();
    await f.prepare();
    const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
    const failure = Object.assign(new Error("recovery directory lookup unavailable"), {
      code: "EIO",
    });
    const exists = fs.existsSync;
    const stat = fs.lstatSync;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (file === root ? false : exists(file)));
    vi.spyOn(fs, "lstatSync").mockImplementation((...args) => {
      if (args[0] === root) {
        throw failure;
      }
      return Reflect.apply(stat, fs, args);
    });
    await expect(
      entrypoint === "inner"
        ? discardPreparedPostgresRecovery(f)
        : discardUpdatePostgresRecovery({ ...f, env: {} }),
    ).rejects.toBe(failure);
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toContain("receipts.sqlite");
  },
);

it("review-17 binds an empty recovery receipt to its creating run", async () => {
  const f = fixture();
  vi.mocked(backup.fingerprintPostgresUpdate).mockRejectedValueOnce(
    new Error("optional scan unavailable"),
  );
  expect(await f.prepare()).toEqual({ prepared: 0, changed: 1 });
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  await expect(discardPreparedPostgresRecovery({ ...f, runId: "different-run" })).rejects.toThrow(
    /run|update/iu,
  );
  expect(fs.existsSync(path.join(root, "receipts.sqlite"))).toBe(true);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  await discardPreparedPostgresRecovery(f);
  expect(fs.existsSync(root)).toBe(false);
});

it("review-17 does not create a second retirement row after capture inspection fails", async () => {
  const f = fixture();
  await f.prepare();
  await f.scope.run(f.reuse);
  await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const receipt = path.join(root, "receipts.sqlite");
  const capturePath = path.join(
    root,
    createHash("sha256").update(f.sourcePath).digest("hex") + ".sqlite",
  );
  const failure = Object.assign(new Error("capture hashing unavailable"), { code: "EIO" });
  const readHash = cryptoDigest.sha256FileSync;
  vi.spyOn(cryptoDigest, "sha256FileSync").mockImplementation((file) => {
    if (file === capturePath) {
      throw failure;
    }
    return readHash(file);
  });
  await expect(
    retainPreparedPostgresRecoveryImage({ ...f, anchorPath: f.targetPath }),
  ).rejects.toBe(failure);
  using db = new DatabaseSync(receipt, { readOnly: true });
  expect(db.prepare("SELECT * FROM replaced_postgres_recovery").all()).toEqual([]);
  expect(fs.readdirSync(root).some((name) => name.startsWith("retained-"))).toBe(false);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("review-17 keeps confirmed retirement receipts until the caller acknowledges release cleanup", async () => {
  const f = fixture();
  await f.prepare();
  const root = path.join(path.dirname(f.releaseRoot), ".postgres-recovery");
  const retained = { ...f, preserveReceipt: true };
  await discardPreparedPostgresRecovery(retained);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(path.join(root, "receipts.sqlite"))).toBe(true);
  {
    using db = new DatabaseSync(path.join(root, "receipts.sqlite"), { readOnly: true });
    expect(db.prepare("SELECT retired FROM prepared_postgres_recovery").get()).toEqual({
      retired: 1,
    });
  }
  await discardPreparedPostgresRecovery(retained);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
  await discardPreparedPostgresRecovery(f);
  expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(root)).toBe(false);
});

it.each(["inner", "configured"] as const)(
  "review-17 never confirms retirement without the requested %s receipt",
  async (entrypoint) => {
    const f = fixture();
    const options = { ...f, preserveReceipt: true };
    await expect(
      entrypoint === "inner"
        ? discardPreparedPostgresRecovery(options)
        : discardUpdatePostgresRecovery({ ...options, env: {} }),
    ).rejects.toThrow(/receipt.*missing/iu);
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it("review-18 keeps verified manifest preimages in the retirement protection set", async () => {
  const f = fixture();
  await f.prepare();
  await f.scope.run(f.reuse);
  await recordPreparedPostgresRecoveryPublication({ ...f, preimage: f.targetPath, reused: true });
  fs.writeFileSync(
    path.join(path.dirname(f.releaseRoot), ".restore"),
    JSON.stringify({
      v: 1,
      runId: f.runId,
      files: [{ live: f.sourcePath, preimage: f.targetPath }],
    }),
  );
  writeValue(f.sourcePath, "changed after capture");
  const expected = fingerprint(f.targetPath);
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) =>
    file === f.targetPath ? false : exists(file),
  );
  await discardPreparedPostgresRecovery(f);
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  expect(fingerprint(f.targetPath)).toBe(expected);
});

it("review-18 records a no-clone outcome before source inspection can fail", async () => {
  const f = fixture();
  const failure = Object.assign(new Error("source inspection failed"), { code: "ENOENT" });
  vi.mocked(physical.readBackupEngine).mockImplementationOnce(() => {
    throw failure;
  });
  await expect(f.prepare()).rejects.toBe(failure);
  const receipt = path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite");
  expect(fs.existsSync(receipt)).toBe(true);
  using db = new DatabaseSync(receipt, { readOnly: true });
  expect(db.prepare("SELECT run_id FROM recovery_run").get()).toEqual({ run_id: f.runId });
  expect(db.prepare("SELECT * FROM creating_postgres_recovery").all()).toEqual([]);
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  await expect(
    discardPreparedPostgresRecovery({ ...f, preserveReceipt: true }),
  ).resolves.toBeUndefined();
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("review-18 does not reuse a PID-only temporary path left by interrupted startup", async () => {
  const f = fixture();
  const temporary = `${f.targetPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, "retained interrupted publication");
  vi.mocked(backup.clonePostgresUpgrade).mockImplementation(async (...args) => {
    if (fs.existsSync(args[1])) {
      throw new Error("PostgreSQL clone anchor already exists; refusing to overwrite it");
    }
    return copiedFixture(args[0], args[1], args[6]);
  });
  await expect(f.publish(false)).resolves.toBeUndefined();
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledOnce();
  expect(vi.mocked(backup.clonePostgresUpgrade).mock.calls[0]?.[1]).not.toBe(temporary);
  expect(fs.readFileSync(temporary, "utf8")).toBe("retained interrupted publication");
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it.each(["mismatch", "lookalike", "io", "custody"] as const)(
  "review-18 defers only a verified retirement identity mismatch: %s",
  async (kind) => {
    const f = fixture();
    await f.prepare();
    const file = path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite");
    const before = fingerprint(file);
    const error =
      kind === "mismatch" || kind === "custody"
        ? new PostgresRecoveryDatabaseMismatchError()
        : Object.assign(
            new Error("Prepared PostgreSQL recovery belongs to a different database connection"),
            kind === "io" ? { code: "EIO" } : {},
          );
    const controller = new AbortController();
    const lost = new Error("custody lost before retirement result");
    vi.mocked(backup.retirePostgresUpgrade).mockImplementationOnce(async () => {
      if (kind === "custody") {
        controller.abort(lost);
      }
      throw error;
    });
    const result = discardPreparedPostgresRecovery({ ...f, signal: controller.signal });
    if (kind === "mismatch") {
      await expect(result).rejects.toBeInstanceOf(PreparedPostgresRecoveryRetainedError);
    } else {
      await expect(result).rejects.toBe(kind === "custody" ? lost : error);
    }
    expect(fingerprint(file)).toBe(before);
    using db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare("SELECT retired FROM prepared_postgres_recovery").get()).toEqual({
      retired: 0,
    });
  },
);

it.each(["mismatch", "lookalike", "custody"] as const)(
  "final cutover: defers only a proven optional survivor endpoint mismatch: %s",
  async (kind) => {
    const f = fixture();
    await f.prepare();
    expect(await f.scope.run(f.reuse)).toBe(true);
    const controller = new AbortController();
    const lost = new Error("survivor custody lost");
    const error =
      kind === "lookalike"
        ? Object.assign(new Error(new PostgresRecoveryDatabaseMismatchError().message), {
            code: "EIO",
          })
        : new PostgresRecoveryDatabaseMismatchError();
    vi.mocked(backup.readPostgresBackupFamily).mockImplementationOnce(async () => {
      if (kind === "custody") {
        controller.abort(lost);
      }
      throw error;
    });
    const file = path.join(path.dirname(f.releaseRoot), ".postgres-recovery", "receipts.sqlite");
    const before = fingerprint(file);
    const result = discardPreparedPostgresRecovery({
      ...f,
      activeAnchors: [f.targetPath],
      signal: controller.signal,
    });
    if (kind === "mismatch") {
      await expect(result).rejects.toBeInstanceOf(PreparedPostgresRecoveryRetainedError);
    } else {
      await expect(result).rejects.toBe(kind === "custody" ? lost : error);
    }
    expect(fingerprint(file)).toBe(before);
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "review-18 preserves typed retirement results across the worker boundary: cancelled=%s",
  async (cancelled) => {
    const f = fixture();
    vi.mocked(backup.retirePostgresUpgrade).mockRestore();
    const config = {
      database: {
        ...f.config.database,
        postgres: { connection: "postgresql://localhost/cutover_test" },
      },
    };
    const controller = new AbortController();
    const reason = new Error("retirement cancelled");
    vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementationOnce(async (task) => {
      expect(task).toMatchObject({ operation: "retire-upgrade" });
      if (cancelled) {
        controller.abort(reason);
      }
      return { retirement: "database-mismatch" };
    });
    const result = backup.retirePostgresUpgrade(
      f.targetPath,
      config,
      [f.sourcePath],
      "a".repeat(64),
      controller.signal,
    );
    if (cancelled) {
      await expect(result).rejects.toBe(reason);
    } else {
      await expect(result).rejects.toBeInstanceOf(PostgresRecoveryDatabaseMismatchError);
    }
  },
);

it("review-19 retries receipt initialization after the run binding cannot be written", async () => {
  const f = fixture();
  const open = nodeSqlite.openNodeSqliteDatabase;
  const error = Object.assign(new Error("receipt volume full"), { code: "ENOSPC" });
  const opening = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation((...args) => {
    const db = open(...args);
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.startsWith("INSERT INTO recovery_run")) {
        throw error;
      }
      return prepare(sql);
    });
    return db;
  });
  await expect(openCloneReceipt({ ...f, kind: "startup" })).rejects.toThrow(error);
  opening.mockRestore();
  expect(
    fs
      .readdirSync(path.dirname(f.releaseRoot))
      .filter((name) => name.startsWith(".postgres-receipt-")),
  ).toEqual([]);
  expect(fs.existsSync(receiptFile(f.releaseRoot))).toBe(false);
  using db = await openCloneReceipt({ ...f, kind: "startup" });
  expect(db.prepare("SELECT run_id FROM recovery_run").all()).toEqual([{ run_id: f.runId }]);
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
});

it.each(["pre-existing", "replaced", "not empty"] as const)(
  "final cutover: failed receipt initialization preserves a %s recovery directory",
  async (scenario) => {
    const f = fixture();
    const root = path.dirname(receiptFile(f.releaseRoot));
    if (scenario === "pre-existing") {
      fs.mkdirSync(root);
    }
    vi.spyOn(durability, "publishFileExclusive").mockImplementationOnce(async () => {
      if (scenario === "replaced") {
        fs.renameSync(root, root + ".old");
        fs.mkdirSync(root);
      }
      if (scenario === "not empty") {
        fs.writeFileSync(path.join(root, "retained"), "evidence");
      }
      throw Object.assign(new Error("Fixture receipt publication failed"), { code: "ENOSPC" });
    });
    await expect(openCloneReceipt({ ...f, kind: "prepared" })).rejects.toThrow(
      "Fixture receipt publication failed",
    );
    expect(fs.lstatSync(root).isDirectory()).toBe(true);
    expect(fs.readdirSync(root)).toEqual(scenario === "not empty" ? ["retained"] : []);
    expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it("review-19 makes clone-intent commits durable through rollback-journal removal", async () => {
  const f = fixture();
  using db = await openCloneReceipt({ ...f, kind: "prepared" });
  expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
  expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 3 });
});

it.skipIf(process.platform === "win32")(
  "review-19 recovers a hot receipt journal before retiring only committed captures",
  async () => {
    const f = fixture();
    await f.prepare();
    const file = receiptFile(f.releaseRoot);
    createHotSqliteRollbackJournal({
      path: file,
      mutationSql: "UPDATE prepared_postgres_recovery SET retired = 1",
    });
    expect(fs.existsSync(`${file}-journal`)).toBe(true);
    await discardPreparedPostgresRecovery({ ...f, preserveReceipt: true });
    expect(backup.retirePostgresUpgrade).toHaveBeenCalledTimes(1);
    using db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare("SELECT retired FROM prepared_postgres_recovery").all()).toEqual([
      { retired: 1 },
    ]);
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'openclaw_hot_journal_pressure'")
        .all(),
    ).toEqual([]);
    expect(fs.existsSync(`${file}-journal`)).toBe(false);
  },
);

it.each(["receipt I/O", "uncertain DROP acknowledgment"])(
  "review-19 propagates unexpected startup cleanup failure: %s",
  async (failure) => {
    const f = fixture();
    await f.prepare();
    writeValue(f.sourcePath, "acknowledged-after-capture");
    const error = new Error(failure);
    vi.mocked(backup.retirePostgresUpgrade).mockRejectedValueOnce(error);
    await expect(f.publish()).rejects.toThrow(error);
    expect(fs.existsSync(receiptFile(f.releaseRoot))).toBe(true);
    using db = new DatabaseSync(receiptFile(f.releaseRoot), { readOnly: true });
    expect(db.prepare("SELECT retired FROM prepared_postgres_recovery").all()).toEqual([
      { retired: 0 },
    ]);
    expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
  },
);

it("review-19 retains a verified mismatch during startup without swallowing other errors", async () => {
  const f = fixture();
  await f.prepare();
  writeValue(f.sourcePath, "acknowledged-after-capture");
  vi.mocked(backup.retirePostgresUpgrade).mockRejectedValueOnce(
    new PostgresRecoveryDatabaseMismatchError(),
  );
  await expect(f.publish()).resolves.toBeUndefined();
  expect(fs.existsSync(receiptFile(f.releaseRoot))).toBe(true);
  expect(fingerprint(f.targetPath)).toBe(fingerprint(f.sourcePath));
});

it.each(["malformed source", "unreadable include", "outside path", "lost custody"] as const)(
  "final cutover: config fallback refuses %s before cloning",
  async (which) => {
    const f = fixture("state/openclaw.sqlite");
    const configPath = path.join(f.root, "openclaw.json");
    fs.writeFileSync(
      configPath,
      which === "unreadable include"
        ? JSON.stringify({ $include: "./missing.json" })
        : which === "malformed source"
          ? "{"
          : JSON.stringify({ agents: { defaults: { heartbeat: { every: "4h" } } } }),
    );
    let checks = 0;
    const result = prepareUpdatePostgresRecovery({
      releaseRoot: f.releaseRoot,
      runId: f.runId,
      sourcePaths: [
        which === "outside path" ? path.join(path.dirname(f.root), "other.sqlite") : f.sourcePath,
      ],
      env: {
        ...process.env,
        HOME: f.root,
        OPENCLAW_HOME: f.root,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_STATE_DIR: f.root,
      },
      signal: new AbortController().signal,
      assertCurrent() {
        if (++checks === 2 && which === "lost custody") {
          throw new Error("Config check lost custody");
        }
      },
    });
    await expect(result).rejects.toThrow(
      which === "outside path"
        ? "outside the update restore boundary"
        : which === "lost custody"
          ? "Config check lost custody"
          : which === "unreadable include"
            ? /config could not be read/iu
            : /valid source configuration/u,
    );
    expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
    expect(fs.existsSync(receiptFile(f.releaseRoot))).toBe(false);
  },
);

it("review-19 declines online capture for successfully inspected physical SQLite", async () => {
  const f = fixture();
  vi.mocked(physical.readBackupEngine).mockReturnValueOnce({ engine: "sqlite" });
  await expect(f.prepare()).resolves.toEqual({ prepared: 0, changed: 0 });
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  using db = new DatabaseSync(receiptFile(f.releaseRoot), { readOnly: true });
  expect(db.prepare("SELECT run_id FROM recovery_run").all()).toEqual([{ run_id: f.runId }]);
  expect(db.prepare("SELECT * FROM prepared_postgres_recovery").all()).toEqual([]);
});

it("review-19 accepts preinitialized empty receipts only for their creating run", async () => {
  const f = fixture();
  await ensurePreparedPostgresRecoveryReceipt(f);
  const original = fingerprint(receiptFile(f.releaseRoot));
  await expect(
    ensurePreparedPostgresRecoveryReceipt({ ...f, runId: "another-run" }),
  ).rejects.toThrow("does not match");
  expect(fingerprint(receiptFile(f.releaseRoot))).toBe(original);
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  await expect(f.prepare()).resolves.toEqual({ prepared: 1, changed: 0 });
  await expect(f.prepare()).rejects.toThrow("already exists");
  expect(backup.clonePostgresUpgrade).toHaveBeenCalledTimes(1);
});

it("review-19 does not replace a receipt that appears during private initialization", async () => {
  const f = fixture();
  let competingDigest: string | undefined;
  vi.spyOn(durability, "publishFileExclusive").mockImplementation(async (params) => {
    expect(fs.existsSync(params.targetPath)).toBe(false);
    fs.copyFileSync(params.sourcePath, params.targetPath);
    {
      using competing = new DatabaseSync(params.targetPath);
      competing.prepare("UPDATE recovery_run SET run_id = ?").run("competing-run");
    }
    competingDigest = fingerprint(params.targetPath);
    throw Object.assign(new Error("destination exists"), { code: "EEXIST" });
  });
  await expect(openCloneReceipt({ ...f, kind: "startup" })).rejects.toThrow("destination exists");
  expect(competingDigest).toBeDefined();
  expect(fingerprint(receiptFile(f.releaseRoot))).toBe(competingDigest);
  expect(
    fs
      .readdirSync(path.dirname(f.releaseRoot))
      .filter((name) => name.startsWith(".postgres-receipt-")),
  ).toEqual([]);
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
});

it("review-19 propagates physical inspection failure without cloning", async () => {
  const f = fixture();
  const error = new Error("source inspection I/O failure");
  vi.mocked(physical.readBackupEngine).mockImplementationOnce(() => {
    throw error;
  });
  await expect(f.prepare()).rejects.toThrow(error);
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  using db = new DatabaseSync(receiptFile(f.releaseRoot), { readOnly: true });
  expect(db.prepare("SELECT run_id FROM recovery_run").all()).toEqual([{ run_id: f.runId }]);
  expect(db.prepare("SELECT * FROM prepared_postgres_recovery").all()).toEqual([]);
});

async function prepareCandidateOnlyReceipt() {
  const { root, releaseRoot, runId, sourcePath } = fixture("state/openclaw.sqlite");
  const configPath = path.join(root, "openclaw.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ database: { engine: "postgres" }, candidateOnlyFeature: true }),
  );
  const options = {
    releaseRoot,
    runId,
    env: {
      HOME: root,
      OPENCLAW_HOME: root,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_STATE_DIR: root,
    },
    signal: new AbortController().signal,
  };
  await expect(
    prepareUpdatePostgresRecovery({ ...options, sourcePaths: [sourcePath] }),
  ).resolves.toEqual({ prepared: 0, changed: 0 });
  const receipt = receiptFile(releaseRoot);
  return { options, sourcePath, configPath, receipt, recovery: path.dirname(receipt) };
}

it("cleanup closure C1 preserves then removes the exact candidate-only receipt", async () => {
  const { options, receipt, recovery } = await prepareCandidateOnlyReceipt();
  expect(fs.readdirSync(recovery)).toEqual(["receipts.sqlite"]);
  const before = fingerprint(receipt);
  await discardUpdatePostgresRecovery({ ...options, preserveReceipt: true });
  expect(fingerprint(receipt)).toBe(before);
  await discardUpdatePostgresRecovery(options);
  expect(fs.existsSync(recovery)).toBe(false);
  expect(physical.readBackupEngine).not.toHaveBeenCalled();
  expect(backup.fingerprintPostgresUpdate).not.toHaveBeenCalled();
  expect(backup.clonePostgresUpgrade).not.toHaveBeenCalled();
  expect(backup.readPostgresBackupFamily).not.toHaveBeenCalled();
  expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
});

it("cleanup closure C1 requires matching receipt and manifest ownership", async () => {
  const { options, receipt } = await prepareCandidateOnlyReceipt();
  const before = fingerprint(receipt);
  await expect(discardUpdatePostgresRecovery({ ...options, runId: "other" })).rejects.toThrow(
    "does not match this update run",
  );
  await expect(
    discardUpdatePostgresRecovery({ ...options, requireRestoreManifest: true }),
  ).rejects.toThrow(PreparedPostgresRecoveryRetainedError);
  const manifest = path.join(path.dirname(options.releaseRoot), ".restore");
  fs.writeFileSync(manifest, JSON.stringify({ v: 1, runId: "other", files: [] }));
  await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow(
    PreparedPostgresRecoveryRetainedError,
  );
  expect(fingerprint(receipt)).toBe(before);
  fs.writeFileSync(manifest, JSON.stringify({ v: 1, runId: options.runId, files: [] }));
  await discardUpdatePostgresRecovery({ ...options, requireRestoreManifest: true });
  expect(fs.existsSync(receipt)).toBe(false);
});

it("cleanup closure C1 keeps unexpected files and never creates a missing receipt", async () => {
  const { options, receipt, recovery } = await prepareCandidateOnlyReceipt();
  const witness = path.join(recovery, "unknown.sqlite");
  fs.writeFileSync(witness, "unclaimed");
  await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow();
  expect(fs.readFileSync(witness, "utf8")).toBe("unclaimed");
  fs.unlinkSync(witness);
  fs.unlinkSync(receipt);
  await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow();
  expect(fs.readdirSync(recovery)).toEqual([]);
});

it("cleanup closure C1 propagates a damaged image table instead of treating it as empty", async () => {
  const { options, receipt } = await prepareCandidateOnlyReceipt();
  {
    using db = new DatabaseSync(receipt);
    db.exec("DROP TABLE replaced_postgres_recovery");
  }
  const before = fingerprint(receipt);
  await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow("no such table");
  expect(fingerprint(receipt)).toBe(before);
});

it("cleanup closure C1 stops if custody is lost while reading config", async () => {
  const { options, receipt } = await prepareCandidateOnlyReceipt();
  let current = true;
  const discard = discardUpdatePostgresRecovery({
    ...options,
    assertCurrent() {
      if (!current) {
        throw new Error("Discard lost custody");
      }
    },
  });
  current = false;
  await expect(discard).rejects.toThrow("Discard lost custody");
  expect(fs.existsSync(receipt)).toBe(true);
});

it.each([
  ["malformed config", "{", /valid source configuration/u],
  [
    "unreadable include",
    JSON.stringify({ $include: "./missing.json" }),
    /config could not be read/iu,
  ],
] as const)("cleanup closure C1 retains the receipt for %s", async (_name, contents, failure) => {
  const { options, configPath, receipt } = await prepareCandidateOnlyReceipt();
  fs.writeFileSync(configPath, contents);
  await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow(failure);
  expect(fs.existsSync(receipt)).toBe(true);
});

it.each(["creating", "prepared", "published", "replaced"] as const)(
  "cleanup closure C1 requires supported config for %s evidence even without private anchors",
  async (kind) => {
    const { options, receipt, sourcePath } = await prepareCandidateOnlyReceipt();
    const digest = "a".repeat(64);
    const anchor = createHash("sha256").update(sourcePath).digest("hex") + ".sqlite";
    {
      using db = new DatabaseSync(receipt);
      if (kind === "published") {
        db.prepare(`INSERT INTO published_postgres_recovery
          (run_id, source_path, database_identity, anchor_sha256, anchor_path, source_anchor_sha256)
          VALUES (?, ?, ?, ?, ?, ?)`).run(
          options.runId,
          sourcePath,
          digest,
          digest,
          `${sourcePath}.pre-candidate`,
          digest,
        );
      } else if (kind === "creating") {
        db.prepare(`INSERT INTO creating_postgres_recovery
          (run_id, source_path, database_identity, anchor_sha256, anchor_name, kind, store_id,
           namespace, retired) VALUES (?, ?, ?, ?, ?, 'prepared', 'test-store', ?, 1)`).run(
          options.runId,
          sourcePath,
          digest,
          digest,
          anchor,
          `restore_${"a".repeat(32)}`,
        );
      } else {
        db.prepare(`INSERT INTO ${kind}_postgres_recovery
          (run_id, source_path, database_identity, anchor_sha256, anchor_name, retired)
          VALUES (?, ?, ?, ?, ?, 1)`).run(
          options.runId,
          sourcePath,
          digest,
          digest,
          kind === "prepared" ? anchor : `retained-${digest}.sqlite`,
        );
      }
    }
    const before = fingerprint(receipt);
    await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow(
      "requires valid source configuration",
    );
    await expect(
      discardUpdatePostgresRecovery({ ...options, requireRestoreManifest: true }),
    ).rejects.toThrow("requires valid source configuration");
    expect(fingerprint(receipt)).toBe(before);
    expect(backup.readPostgresBackupFamily).not.toHaveBeenCalled();
    expect(backup.retirePostgresUpgrade).not.toHaveBeenCalled();
  },
);

it.for(["parent permissions", "rmdir failure"] as const)(
  "cleanup regression R3: preserves the same receipt across %s and retries discard",
  async (failure, context) => {
    if (
      failure === "parent permissions" &&
      (process.platform === "win32" || process.getuid?.() === 0)
    ) {
      context.skip();
      return;
    }
    const { options, receipt, recovery } = await prepareCandidateOnlyReceipt();
    const parent = path.dirname(recovery);
    const before = fingerprint(receipt);
    const mode = fs.statSync(parent).mode & 0o777;
    const remove = fs.rmdirSync;
    const injected = vi.spyOn(fs, "rmdirSync").mockImplementation((target, ...rest) => {
      if (failure === "rmdir failure" && target === recovery) {
        throw Object.assign(new Error("Fixture directory removal refused"), { code: "EACCES" });
      }
      return remove(target, ...rest);
    });
    try {
      if (failure === "parent permissions") {
        fs.chmodSync(parent, 0o500);
      }
      await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow();
    } finally {
      if (failure === "parent permissions") {
        fs.chmodSync(parent, mode);
      }
      injected.mockRestore();
    }
    expect(fingerprint(receipt)).toBe(before);
    await expect(discardUpdatePostgresRecovery({ ...options, runId: "other" })).rejects.toThrow(
      "does not match this update run",
    );
    await discardUpdatePostgresRecovery(options);
    expect(fs.readdirSync(parent)).toEqual(["openclaw"]);
  },
);

it.each(["new receipt", "new directory"] as const)(
  "cleanup regression R3: does not restore over a %s",
  async (replacement) => {
    const { options, receipt, recovery } = await prepareCandidateOnlyReceipt();
    const remove = fs.rmdirSync;
    const error = Object.assign(new Error("Fixture directory changed"), { code: "ENOTEMPTY" });
    vi.spyOn(fs, "rmdirSync").mockImplementation((target, ...rest) => {
      if (target !== recovery) {
        return remove(target, ...rest);
      }
      if (replacement === "new directory") {
        fs.renameSync(recovery, recovery + ".moved");
        fs.mkdirSync(recovery);
      } else {
        fs.writeFileSync(receipt, "new owner's receipt", { flag: "wx" });
      }
      throw error;
    });
    await expect(discardUpdatePostgresRecovery(options)).rejects.toThrow();
    if (replacement === "new receipt") {
      expect(fs.readFileSync(receipt, "utf8")).toBe("new owner's receipt");
    } else {
      expect(fs.readdirSync(recovery)).toEqual([]);
    }
  },
);
