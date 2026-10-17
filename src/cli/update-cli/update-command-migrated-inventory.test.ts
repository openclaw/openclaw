import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as schema from "../../infra/update-candidate-state.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { inspectActivatedUpdateState } from "./update-command-migrated.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  { owner: "plugin", fails: false },
  { owner: "agent", fails: true },
  { owner: "registration", fails: true },
] as const)(
  "checks the agent schema only for agent-owned databases ($owner)",
  async ({ owner, fails }) => {
    const root = path.resolve("fixture-candidate");
    const env = { OPENCLAW_STATE_DIR: path.join(root, "state-root") };
    const shared = resolveOpenClawStateSqlitePath(env);
    const other = path.join(env.OPENCLAW_STATE_DIR, "store.sqlite");
    const versions = [
      { path: shared, userVersion: 4 },
      { path: other, userVersion: 1 },
    ];
    vi.spyOn(schema, "readUpdateStateSchemaVersions").mockImplementation(
      async ({ onInventory }) => {
        onInventory?.(
          new Map([
            [
              other,
              {
                spellings: [other],
                ...(owner === "agent" ? { owners: [{ role: "agent", agentId: "main" }] } : {}),
                ...(owner === "registration" ? { registeredPaths: [other] } : {}),
              },
            ],
          ]),
        );
        return versions;
      },
    );
    const result: UpdateRunResult = { status: "ok", mode: "npm", root, steps: [], durationMs: 0 };
    await inspectActivatedUpdateState({
      root,
      result,
      config: {},
      env,
      schemaVersions: versions,
      candidateSchemaVersions: { state: 4, agent: 2 },
    });
    expect(result.status).toBe(fails ? "error" : "ok");
    if (fails) {
      expect(result.steps[0]?.stderrTail).toContain(other);
    } else {
      expect(result.steps).toEqual([]);
    }
  },
);
