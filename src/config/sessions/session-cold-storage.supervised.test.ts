import path from "node:path";
import { expect, it } from "vitest";
import { OpenClawStateExternalOwnershipError } from "../../infra/sqlite-lifecycle-errors.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { claimOpenClawStateOwnership } from "../../state/openclaw-state-ownership-operations.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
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
it("archives and restores transcripts under external supervision", async () => {
  await withOpenClawTestState(
    { label: "supervised-cold-storage", env: { OPENCLAW_SUPERVISOR_MODE: "external" } },
    async (state) => {
      const fixture = await createSessionColdStorageFixture(
        path.join(state.agentDir(), "openclaw-agent.sqlite"),
      );
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      claimOpenClawStateOwnership("fixture-supervisor", { env: state.env });
      await closeOpenClawStateDatabaseAsync();
      await expect(
        runSessionColdStorageMaintenance({
          config: maintenanceConfig(fixture.scope.storePath, true, 30),
        }),
      ).resolves.toEqual({ archivedTranscripts: 1, externalizedTranscripts: 0 });
      expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
      await closeOpenClawAgentDatabasesAsync();
      await expect(
        restoreSessionColdTranscript({
          ...fixture.scope,
          env: { OPENCLAW_STATE_DIR: state.stateDir },
        }),
      ).rejects.toBeInstanceOf(OpenClawStateExternalOwnershipError);
      expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
      await closeOpenClawAgentDatabasesAsync();
      await restoreSessionColdTranscript(fixture.scope);
      expect(fixture.snapshot()).toEqual(fixture.original);
    },
  );
});
