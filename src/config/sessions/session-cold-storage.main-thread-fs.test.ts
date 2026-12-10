import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { observeMainThreadFs } from "../../test-utils/main-thread-fs-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  historicalId,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";

it.each(["hot", "archived", "maintenance"])(
  "checks owned Gateway %s access without synchronous filesystem work on the host",
  async (kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const gatewayOwner = acquireGatewayStateOwner({
        databasePath: resolveOpenClawStateSqlitePath(state.env),
        payload: {
          pid: process.pid,
          createdAt: new Date().toISOString(),
          configPath: state.configPath,
          role: "gateway",
          processNamespace: readGatewayLockProcessNamespace(),
        },
      });
      try {
        const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
        const fixture = await createSessionColdStorageFixture(storePath);
        const events = loadTranscriptEventsSync(fixture.scope);
        if (kind === "archived") {
          await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) });
          expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
        }
        const filesystem = observeMainThreadFs();
        try {
          if (kind === "maintenance") {
            await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) });
          } else {
            await restoreSessionColdTranscript(fixture.scope);
          }
        } finally {
          filesystem[Symbol.dispose]();
        }
        if (kind === "maintenance") {
          expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
        } else {
          expect(loadTranscriptEventsSync(fixture.scope)).toEqual(events);
          expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeUndefined();
        }
        expect(filesystem.stacks()).toEqual([]);
      } finally {
        await closeOpenClawAgentDatabasesAsync();
        gatewayOwner.release();
      }
    }),
);

it("refuses archived restoration when its database is replaced at the commit grant", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    const fixture = await createSessionColdStorageFixture(storePath);
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) });
    let before = fixture.snapshot();
    const detached = storePath + ".detached";
    let replaced = false;
    const original = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
    const spy = vi
      .spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation")
      .mockImplementation((params) =>
        original(
          params.expectedMessageType === "reclaimed"
            ? {
                ...params,
                onCommitRequest() {
                  before = fixture.snapshot();
                  fs.renameSync(storePath, detached);
                  fs.writeFileSync(storePath, "replacement");
                  replaced = true;
                  params.onCommitRequest();
                },
              }
            : params,
        ),
      );
    try {
      await expect(restoreSessionColdTranscript(fixture.scope)).rejects.toThrow();
      expect(replaced).toBe(true);
      expect(fs.readFileSync(storePath, "utf8")).toBe("replacement");
    } finally {
      spy.mockRestore();
      if (replaced) {
        fs.unlinkSync(storePath);
        fs.renameSync(detached, storePath);
      }
    }
    expect(fixture.snapshot()).toEqual(before);
    expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
  }));
