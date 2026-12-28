import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { repairLegacySessionEntryStates } from "../../commands/doctor-session-delivery-state.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { explainMovedFolder } from "./foreign-agent-folder.js";
import { runSessionStartupMigration } from "./startup-migration-runtime.js";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../../packages/terminal-core/src/note.js", async (original) => ({
  ...(await original<typeof import("../../../packages/terminal-core/src/note.js")>()),
  note,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  note.mockClear();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

async function createDatabases(databases: Record<string, string>) {
  const stateDir = fs.realpathSync.native(tempDirs.make("openclaw-foreign-folder-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_PROFILE: undefined };
  const agentsDir = path.join(stateDir, "agents");
  const paths = Object.entries(databases).map(([folder, agentId]) => {
    const pathname = path.join(agentsDir, folder, "agent", "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId, env, path: pathname });
    return pathname;
  });
  await closeOpenClawAgentDatabasesAsync(stateDir);
  return { env, stateDir, agentsDir, database: paths[0]! };
}

async function refuse(cfg: OpenClawConfig, fixture: Awaited<ReturnType<typeof createDatabases>>) {
  const { env, database } = fixture;
  const before = fs.readFileSync(database);
  const log = { info: vi.fn(), warn: vi.fn() };
  const gateway = await runSessionStartupMigration({ cfg, env, log }).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  await expect(repairLegacySessionEntryStates({ apply: true, cfg, env })).rejects.toThrow(
    "Doctor stopped",
  );
  expect(gateway).toBeDefined();
  expect(fs.readFileSync(database)).toEqual(before);
  return { gateway, doctor: note.mock.calls.map(([text]) => text) };
}

it.each<{ layout: string; databases: Record<string, string>; agents: string[] }>([
  { layout: "the owner has no folder", databases: { former: "scribe" }, agents: ["scribe"] },
  { layout: "the owner was removed", databases: { former: "scribe" }, agents: [] },
  {
    layout: "the owner has its own database",
    databases: { former: "scribe", scribe: "scribe" },
    agents: ["scribe"],
  },
])("names the folder and its owner when $layout", async ({ databases, agents }) => {
  const fixture = await createDatabases(databases);
  const entries = Object.fromEntries(["main", ...agents].map((id) => [id, {}]));
  const { gateway, doctor } = await refuse({ agents: { entries } }, fixture);
  expect(gateway).toBe(
    [
      `Agent folder "${path.join(fixture.agentsDir, "former")}" holds the chat database of agent "scribe", but OpenClaw looks for it in "${path.join(fixture.agentsDir, "scribe")}". OpenClaw does not start, so that nothing is lost.`,
      "Do not move the folder away and start OpenClaw without it: worktrees and remote machines of these chats can then be removed",
    ].join("\n"),
  );
  expect(doctor).toEqual([gateway]);
});

it("names the default folder when the owner has a custom agentDir", async () => {
  const fixture = await createDatabases({ former: "scribe" });
  const agentDir = path.join(fixture.agentsDir, "archive", "agent");
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, scribe: { agentDir } } } };
  const { gateway } = await refuse(cfg, fixture);
  expect(gateway).toContain(`looks for it in "${path.join(fixture.agentsDir, "scribe")}"`);
});

it("keeps the old message with a custom session store", async () => {
  const fixture = await createDatabases({ former: "scribe" });
  const store = path.join(fixture.stateDir, "stores", "{agentId}", "sessions.json");
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {}, scribe: {} } },
    session: { store },
  };
  const { gateway, doctor } = await refuse(cfg, fixture);
  expect(gateway).toContain("belongs to agent scribe; requested agent former");
  expect(doctor).toEqual([]);
});

it("says nothing when the folder name already stands for its owner", async () => {
  const { env, database } = await createDatabases({ "Retired Agent": "retired-agent" });
  const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
  expect(await explainMovedFolder(cfg, env, database)).toBeUndefined();
});
