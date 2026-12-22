import path from "node:path";
import { expect, it } from "vitest";
import { replaceSessionEntryInDatabase } from "../../../config/sessions/session-accessor.sqlite-entry-mutation.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { inspectDoctorModelReferences } from "./model-reference-inventory.js";

it.each([
  { directory: "former", inferred: true },
  { directory: "active", inferred: false },
  { directory: "harness", inferred: false },
  { directory: "openclaw", inferred: false },
])(
  "only replaces inferred directory names when scanning $directory",
  async ({ directory, inferred }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg = {
        acp: { allowedAgents: ["harness"] },
        agents: {
          ownership: "explicit" as const,
          entries: { scribe: { agentDir: state.statePath("agent-data", "scribe") }, active: {} },
        },
      };
      await state.writeConfig(cfg);
      const databasePath = path.join(state.agentDir(directory), "openclaw-agent.sqlite");
      runOpenClawAgentWriteTransaction(
        (database) => {
          replaceSessionEntryInDatabase(database, "agent:scribe:retained", {
            sessionId: "retained",
            updatedAt: 1,
            providerOverride: "synthetic",
            modelOverride: "retained-model",
          });
        },
        { agentId: "scribe", path: databasePath, env: state.env },
      );
      await closeOpenClawAgentDatabasesAsync(state.root);

      const scan = await inspectDoctorModelReferences({
        cfg,
        env: state.env,
        matches: (model) => model === "synthetic/retained-model",
      });
      if (!inferred) {
        expect(scan.references).toEqual([]);
        return;
      }
      expect(scan.references).toMatchObject([
        { agentId: "scribe", path: "sessions.scribe.agent:scribe:retained.modelOverride" },
      ]);
      expect(scan.warnings).not.toContainEqual(
        expect.stringContaining("Session model reference scan"),
      );
    });
  },
);
