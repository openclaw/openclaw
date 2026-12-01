import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSessionColdStorageTargets } from "./session-cold-storage-targets.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";
import * as workerResources from "./session-transcript-worker-resources.js";

it("skips an agent database that first use creates during the pass", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
    const prepare = workerResources.prepareSessionStoreCandidatesInWorker;
    let created = false;
    // First use (cron.add, the first agent run) creates the database after discovery captured it.
    vi.spyOn(workerResources, "prepareSessionStoreCandidatesInWorker").mockImplementation(
      async (request) => {
        const result = await prepare(request);
        if ("inventory" in request && !created) {
          created = true;
          await createSessionColdStorageFixture(storePath);
        }
        return result;
      },
    );
    expect((await prepareSessionColdStorageTargets(maintenanceConfig(storePath))).stores).toEqual(
      [],
    );
    expect(created).toBe(true);
    const { stores } = await prepareSessionColdStorageTargets(maintenanceConfig(storePath));
    expect(stores.map(({ ownerStorePath }) => ownerStorePath)).toEqual([storePath]);
  }));
