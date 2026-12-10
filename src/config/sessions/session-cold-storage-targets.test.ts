import { afterEach, expect, it, vi } from "vitest";
import { registerOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { prepareSessionColdStorageTargets } from "./session-cold-storage-targets.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  historicalId,
  maintenanceConfig,
  setTranscriptActivity,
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
      expect((await prepareSessionColdStorageTargets(config)).stores).toEqual([]);
      expect(created).toBe(true);
      const { stores } = await prepareSessionColdStorageTargets(config);
      expect(stores.map(({ databaseOptions }) => databaseOptions.agentId)).toEqual(["main"]);
    }),
);

it.each(["once", "continuously"] as const)(
  "bounds registry discovery retry when the registry changes %s before archival",
  async (churn) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      const fixture = await createSessionColdStorageFixture(storePath);
      setTranscriptActivity(fixture.options, historicalId, 1);
      const discover = workerResources.withSessionHistoryWorkerReadCandidates;
      let discoveryAttempts = 0;
      vi.spyOn(workerResources, "withSessionHistoryWorkerReadCandidates").mockImplementation(
        async (candidates, operation, ...args) =>
          discover(
            candidates,
            async (discovery) => {
              discoveryAttempts++;
              return operation({
                ...discovery,
                readTargetInventory: async (request) => {
                  const result = await discovery.readTargetInventory(request);
                  if (churn === "continuously" || discoveryAttempts === 1) {
                    const agentId = `discovery-race-${discoveryAttempts}`;
                    registerOpenClawAgentDatabase({
                      agentId,
                      path: state.statePath("agents", agentId, "agent", "openclaw-agent.sqlite"),
                      env: state.env,
                    });
                  }
                  return result;
                },
              });
            },
            ...args,
          ),
      );

      const maintenance = runSessionColdStorageMaintenance({
        config: maintenanceConfig(storePath),
      });
      if (churn === "once") {
        await expect(maintenance).resolves.toEqual({
          archivedTranscripts: 1,
          externalizedTranscripts: 0,
        });
      } else {
        await expect(maintenance).rejects.toThrow(
          "Cold maintenance deferred after two agent database registry changes during target discovery",
        );
      }
      expect(discoveryAttempts).toBe(2);
      if (churn === "once") {
        expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
      } else {
        expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeUndefined();
      }
      expect(
        fixture
          .database()
          .prepare("SELECT COUNT(*) AS count FROM session_transcript_cold_archives")
          .get(),
      ).toEqual({ count: churn === "once" ? 1 : 0 });
    }),
);
