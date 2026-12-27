import fs from "node:fs";
import { isMainThread } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { patchConfigHealthEntryToStore } from "../config/io.health-state.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import * as sqliteReads from "../infra/sqlite-readonly-worker.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";

function acquireTestGatewayOwner(databasePath: string, configPath: string) {
  return acquireGatewayStateOwner({
    databasePath,
    payload: {
      pid: process.pid,
      createdAt: new Date().toISOString(),
      configPath,
      role: "gateway",
      processNamespace: readGatewayLockProcessNamespace(),
    },
  });
}

it("prepares cold Gateway read custody asynchronously and reuses warm admission", async () => {
  expect(isMainThread).toBe(true);
  await withOpenClawTestState({ label: "state-read-gateway-custody" }, async (state) => {
    const database = openOpenClawStateDatabase({ env: state.env });
    const owner = acquireTestGatewayOwner(database.path, state.configPath);
    const realpath = vi.spyOn(fs.realpathSync, "native");
    const resolve = fs.promises.realpath.bind(fs.promises);
    const gatewayLookups: number[] = [];
    const asyncRealpath = vi.spyOn(fs.promises, "realpath").mockImplementation((...args) => {
      if (new Error().stack?.includes("gateway-state-owner")) {
        gatewayLookups.push(1);
      }
      return resolve(...args);
    });
    try {
      for (const expectedLookups of [1, 0, 0]) {
        realpath.mockClear();
        gatewayLookups.length = 0;
        await expect(
          executeExistingOpenClawStateRead({ env: state.env }, { type: "backup.runs" }),
        ).resolves.toMatchObject({ ok: true, type: "backup.runs", runs: [] });
        expect(realpath.mock.calls.length).toBe(0);
        expect(gatewayLookups).toHaveLength(expectedLookups);
      }
    } finally {
      realpath.mockRestore();
      asyncRealpath.mockRestore();
      await closeOpenClawStateDatabaseAsync();
      owner.release();
    }
  });
});

it("reads committed config health on the live Gateway without an isolated metadata process", async () => {
  await withOpenClawTestState({ label: "state-read-gateway-config-health" }, async (state) => {
    const { env, configPath } = state;
    const database = openOpenClawStateDatabase({ env });
    const owner = acquireTestGatewayOwner(database.path, configPath);
    // This test process is not a Gateway CLI process. Keep the read worker real and
    // observe the isolated inspection request without trying to attest that process.
    using isolated = vi
      .spyOn(sqliteReads, "runSqliteReadOnlyOperation")
      .mockResolvedValue(undefined);
    const read = () =>
      executeExistingOpenClawStateRead(
        { env },
        { type: "config.health.read", input: undefined },
        { snapshotPreparation: "awaited" },
      );
    const record = (signature: string) =>
      patchConfigHealthEntryToStore(
        { env, homedir: () => state.home, logger: console },
        configPath,
        {
          lastObservedSuspiciousSignature: signature,
        },
      );
    const expected = (signature: string) => ({
      snapshot: {
        state: { entries: { [configPath]: { lastObservedSuspiciousSignature: signature } } },
      },
    });
    try {
      record("before-save");
      await expect(read()).resolves.toMatchObject(expected("before-save"));
      expect(isolated).toHaveBeenCalledWith(
        database.path,
        {
          type: "startupMetadata.readCurrent",
          input: { type: "config.health.read", input: undefined },
        },
        expect.anything(),
      );
      isolated.mockClear();
      record("after-save");
      await expect(withLiveStateReads(read)).resolves.toMatchObject(expected("after-save"));
      expect(isolated).not.toHaveBeenCalled();
    } finally {
      await closeOpenClawStateDatabaseAsync();
      owner.release();
    }
  });
});
