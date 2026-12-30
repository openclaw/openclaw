import fs from "node:fs";
import { expect, it, vi } from "vitest";
import * as snapshots from "../infra/sqlite-snapshot-source.js";
import * as lifecycle from "../state/openclaw-state-db-async-lifecycle.js";
import {
  captureOpenClawStateDatabaseReadAdmission,
  closeOpenClawStateDatabaseByPathAsync,
  isOpenClawStateDatabaseOpen,
} from "../state/openclaw-state-db-cache.js";
import { readAdmittedStateContentVersion } from "../state/openclaw-state-db-content-version.js";
import { resolveDoctorUpdateAdmission } from "./doctor-maintenance-admission.js";
import {
  beginDoctorRepair,
  setupDoctorAdmissionFixture,
} from "./doctor-maintenance.admission.test-support.js";

const fixture = setupDoctorAdmissionFixture();

function observeSettledFiles() {
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now() + 3_000);
}

it("hashes unchanged state once across cold Doctor admission guards without a scope", () => {
  observeSettledFiles();
  const hashes = vi.spyOn(snapshots, "readSqliteSourceContentVersionSync");
  using context = fixture();
  expect(lifecycle.getOpenClawDatabaseMaintenanceScope()).toBeUndefined();
  expect(isOpenClawStateDatabaseOpen(context.database)).toBe(false);
  const other = resolveDoctorUpdateAdmission(context.env);
  for (let guard = 0; guard < 3; guard++) {
    context.admission();
    other.assertCurrent();
  }
  expect(hashes.mock.calls.filter(([pathname]) => pathname === context.database)).toHaveLength(1);
});

it("shares unchanged hashes across Doctor's real maintenance owner and repair scopes", async () => {
  observeSettledFiles();
  const hashes = vi.spyOn(snapshots, "readSqliteSourceContentVersionSync");
  using context = fixture();
  vi.stubEnv("OPENCLAW_STATE_DIR", context.env.OPENCLAW_STATE_DIR);
  const scopes = vi.spyOn(lifecycle, "createOpenClawDatabaseMaintenanceScope");
  const maintenance = await beginDoctorRepair({
    assertCurrent: context.admission,
    beforeStateMutation: async () => {
      expect(isOpenClawStateDatabaseOpen(context.database)).toBe(false);
      expect(scopes.mock.results).toHaveLength(2);
      for (let guard = 0; guard < 3; guard++) {
        for (const result of scopes.mock.results) {
          if (result.type !== "return") {
            throw new Error("Doctor maintenance scope creation failed");
          }
          result.value.run(context.admission);
        }
      }
      expect(hashes.mock.calls.filter(([pathname]) => pathname === context.database)).toHaveLength(
        1,
      );
    },
  });
  try {
    expect(maintenance).toBeDefined();
  } finally {
    await maintenance?.release();
  }
});

it("rehashes a recent source and never promotes its digest when the timestamp settles", async () => {
  using context = fixture();
  const { database, env } = context;
  await closeOpenClawStateDatabaseByPathAsync(database);
  const hashes = vi.spyOn(snapshots, "readSqliteSourceContentVersionSync");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Math.ceil(fs.statSync(database).ctimeMs));
  const read = () => readAdmittedStateContentVersion(database, env);
  const version = read();
  expect(version).toBeDefined();
  expect(read()).toBe(version);
  expect(hashes).toHaveBeenCalledTimes(2);
  clock.mockRestore();
  observeSettledFiles();
  expect(read()).toBe(version);
  expect(read()).toBe(version);
  expect(hashes).toHaveBeenCalledTimes(3);
});

it("drops the digest on close even when the source itself is unchanged", async () => {
  observeSettledFiles();
  using context = fixture();
  const { database, admission } = context;
  const before = captureOpenClawStateDatabaseReadAdmission(database);
  const hashes = vi.spyOn(snapshots, "readSqliteSourceContentVersionSync");
  admission();
  expect(hashes).not.toHaveBeenCalled();
  await closeOpenClawStateDatabaseByPathAsync(database);
  admission();
  expect(captureOpenClawStateDatabaseReadAdmission(database)).not.toBe(before);
  expect(hashes.mock.calls.filter(([file]) => file === database)).toHaveLength(1);
});

it("expires even a scope-local hash when the current read admission closes", async () => {
  using context = fixture();
  const { database, env } = context;
  const scope = lifecycle.createOpenClawDatabaseMaintenanceScope({
    assertDatabaseAccess: (file) => expect(file).toBe(database),
  });
  const read = () => scope.run(() => readAdmittedStateContentVersion(database, env));
  const hashes = vi.spyOn(snapshots, "readSqliteSourceContentVersionSync");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Math.ceil(fs.statSync(database).ctimeMs));
  try {
    const version = read();
    expect(version).toBeDefined();
    expect(read()).toBe(version);
    expect(hashes).toHaveBeenCalledTimes(1);
    await closeOpenClawStateDatabaseByPathAsync(database);
    expect(read()).toBe(version);
    expect(hashes).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
    await scope.close();
  }
});

it("discards a hash when a rollback journal appears during the read", async () => {
  using context = fixture();
  const { database, env } = context;
  const read = () => readAdmittedStateContentVersion(database, env);
  await closeOpenClawStateDatabaseByPathAsync(database);
  const hash = snapshots.readSqliteSourceContentVersionSync;
  const hashes = vi.spyOn(snapshots, "readSqliteSourceContentVersionSync");
  const journal = `${database}-journal`;
  hashes.mockImplementationOnce((file) => {
    const value = hash(file);
    fs.writeFileSync(journal, "journal", { flag: "wx" });
    return value;
  });
  expect(read()).toBeUndefined();
  observeSettledFiles();
  const withJournal = read();
  expect(withJournal).toBeDefined();
  expect(read()).toBe(withJournal);
  expect(hashes).toHaveBeenCalledTimes(2);
  fs.unlinkSync(journal);
  const withoutJournal = read();
  expect(withoutJournal).toBeDefined();
  expect(withoutJournal).not.toBe(withJournal);
  expect(hashes).toHaveBeenCalledTimes(3);
});
