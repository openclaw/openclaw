import { afterEach, expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSessionColdStorageTargets } from "./session-cold-storage-targets.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";
import * as workerResources from "./session-transcript-worker-resources.js";

afterEach(() => vi.restoreAllMocks());

it.each(["configured SQLite path", "default session store"] as const)(
  "skips an agent database that first use creates during the pass: %s",
  async (routing) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      const configured = maintenanceConfig(storePath);
      const config =
        routing === "default session store"
          ? { ...configured, session: { maintenance: configured.session.maintenance } }
          : configured;
      const prepare = workerResources.prepareSessionStoreCandidatesInWorker;
      let created = false;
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
      const history = vi.spyOn(workerResources, "withSessionHistoryWorkerReadCandidates");
      expect((await prepareSessionColdStorageTargets(config)).stores).toEqual([]);
      expect(history).not.toHaveBeenCalled();
      expect(created).toBe(true);
      const { stores } = await prepareSessionColdStorageTargets(config);
      expect(stores.map(({ databaseOptions }) => databaseOptions.agentId)).toEqual(["main"]);
    }),
);
