import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { repairLegacySessionEntryStates } from "../../commands/doctor-session-delivery-state.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "../../state/openclaw-database-preflight.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { runSessionStartupMigration } from "./startup-migration-runtime.js";
import {
  resolveAllAgentSessionStoreCandidateTargetsSync,
  resolveAllAgentSessionStoreTargetsSync,
  resolveConfiguredAgentDatabaseTargets,
} from "./targets.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function formerFolder() {
  const stateDir = fs.realpathSync.native(tempDirs.make("openclaw-former-folder-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const folder = path.join(stateDir, "agents", "former", "agent");
  const database = path.join(folder, "openclaw-agent.sqlite");
  openOpenClawAgentDatabase({ agentId: "scribe", env, path: database });
  await closeOpenClawAgentDatabasesAsync(stateDir);
  return { env, folder, database };
}

type AgentEntries = NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]>;

const config = (entries: AgentEntries): OpenClawConfig => ({
  agents: { entries: { main: {}, ...entries } },
});

async function startAndRepair(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const log = { info: vi.fn(), warn: vi.fn() };
  await runSessionStartupMigration({ cfg, env, log });
  await repairLegacySessionEntryStates({ apply: true, cfg, env });
  return log.warn.mock.calls.flat();
}

it.each<{ owner: string; entries: AgentEntries }>([
  { owner: "is configured with another folder", entries: { scribe: {} } },
  { owner: "is no longer configured", entries: {} },
])("leaves another agent's folder alone when its owner $owner", async ({ entries }) => {
  const { env, folder, database } = await formerFolder();
  const bytes = fs.readFileSync(database);

  const warnings = await startAndRepair(config(entries), env);

  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(`Agent folder ${folder} belongs to agent "scribe"`);
  expect(warnings[0]).not.toContain("config set");
  expect(warnings[0]).toContain("kept but hidden, and new messages are not saved there.");
  expect(fs.readFileSync(database)).toEqual(bytes);
});

it("refuses a custom session store in another agent's folder instead of skipping it", async () => {
  const { env, folder } = await formerFolder();
  const store = path.resolve(folder, "../sessions/sessions.json");
  const log = { info: vi.fn(), warn: vi.fn() };
  const cfg = { ...config({ scribe: {} }), session: { store } };

  await expect(runSessionStartupMigration({ cfg, env, log })).rejects.toThrow(
    "belongs to agent scribe",
  );
  expect(log.warn.mock.calls.flat().join("\n")).not.toContain("new messages are not saved there");
});

it("starts and repairs without a warning once the folder is set again", async () => {
  const { env, folder } = await formerFolder();

  expect(await startAndRepair(config({ scribe: { agentDir: folder } }), env)).toEqual([]);
});

it("does not warn about a folder that its owner uses through a link", async () => {
  const { env, folder } = await formerFolder();
  const link = path.resolve(folder, "../../../linked");
  fs.symlinkSync(folder, link, "junction");

  expect(await startAndRepair(config({ scribe: { agentDir: link } }), env)).toEqual([]);
});

it("repairs beside an old session index once the folder is set again", async () => {
  const { env, folder } = await formerFolder();
  const sessions = path.join(folder, "../sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "sessions.json"), "{}");

  expect(await startAndRepair(config({ scribe: { agentDir: folder } }), env)).toEqual([]);
});

const TRANSCRIPT = "11111111-2222-4333-8444-555555555555.jsonl";
const INDEX = '{"agent:former:main":{"sessionId":"old","updatedAt":1}}';
it.each<{ old: string; files: Record<string, string> }>([
  { old: "an index and a transcript", files: { "sessions.json": INDEX, [TRANSCRIPT]: "{}\n" } },
  { old: "only a transcript", files: { [TRANSCRIPT]: "{}\n" } },
  { old: "an index that cannot be parsed", files: { "sessions.json": "{" } },
])("skips the folder and keeps its older chat files when it has $old", async ({ files }) => {
  const { env, folder } = await formerFolder();
  const sessions = path.resolve(folder, "../sessions");
  fs.mkdirSync(sessions, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(sessions, name), content);
  }

  const [warning] = await startAndRepair(config({}), env);

  expect(warning).toContain(`Agent folder ${folder} belongs to agent "scribe"`);
  expect(warning).toContain(`Older chat files in ${sessions}, if any, are not imported`);
  for (const [name, content] of Object.entries(files)) {
    expect(fs.readFileSync(path.join(sessions, name), "utf8")).toBe(content);
  }
});

it("keeps finding other folders when the old chats of a skipped one cannot be listed", async () => {
  const { env, folder } = await formerFolder();
  fs.writeFileSync(path.resolve(folder, "../sessions"), "");
  const healthy = path.resolve(folder, "../../healthy/sessions");
  fs.mkdirSync(healthy, { recursive: true });
  fs.writeFileSync(path.join(healthy, "sessions.json"), "{}");

  const targets = resolveAllAgentSessionStoreTargetsSync(config({}), { env });

  expect(targets.map(({ agentId }) => agentId)).toContain("healthy");
});

it("still refuses the folder when the agent of that name is configured", async () => {
  const { env } = await formerFolder();

  await expect(startAndRepair(config({ former: {} }), env)).rejects.toThrow(
    "belongs to agent scribe; requested agent former",
  );
});

it("keeps listing a folder whose owner cannot be read", () => {
  const stateDir = fs.realpathSync.native(tempDirs.make("openclaw-former-folder-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const folder = path.join(stateDir, "agents", "former", "agent");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "openclaw-agent.sqlite"), "not a database");
  const onForeignTarget = vi.fn();

  resolveAllAgentSessionStoreTargetsSync(config({}), { env, onForeignTarget });
  const candidates = resolveAllAgentSessionStoreCandidateTargetsSync(config({}), { env });

  expect(onForeignTarget).not.toHaveBeenCalled();
  expect(candidates.map(({ agentId }) => agentId)).toContain("former");
});

it("reports a broken agent folder instead of hiding every other folder", () => {
  const stateDir = fs.realpathSync.native(tempDirs.make("openclaw-former-folder-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  for (const agentId of ["broken", "healthy"]) {
    const sessions = path.join(stateDir, "agents", agentId, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, "sessions.json"), "{}");
  }
  fs.writeFileSync(path.join(stateDir, "agents", "broken", "agent"), "");

  expect(() => resolveAllAgentSessionStoreTargetsSync(config({}), { env })).toThrow("ENOTDIR");
  expect(() => resolveAllAgentSessionStoreCandidateTargetsSync(config({}), { env })).toThrow(
    "ENOTDIR",
  );

  const onUnreadableTarget = vi.fn();
  const targets = resolveAllAgentSessionStoreTargetsSync(config({}), { env, onUnreadableTarget });
  expect(onUnreadableTarget).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ agentId: "broken" }),
    expect.objectContaining({ code: "ENOTDIR" }),
  );
  expect(targets.map(({ agentId }) => agentId)).toEqual(["healthy"]);
});

it.each(["database", "folder"])("does not read an owner through a linked %s", async (linked) => {
  const outside = await formerFolder();
  const stateDir = fs.realpathSync.native(tempDirs.make("openclaw-former-folder-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const agent = path.join(stateDir, "agents", "local");
  const sessions = path.join(agent, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "sessions.json"), "{}");
  if (linked === "folder") {
    fs.symlinkSync(outside.folder, path.join(agent, "agent"), "junction");
  } else {
    fs.mkdirSync(path.join(agent, "agent"));
    fs.symlinkSync(outside.database, path.join(agent, "agent", "openclaw-agent.sqlite"));
  }
  const onForeignTarget = vi.fn();

  const targets = resolveAllAgentSessionStoreTargetsSync(config({}), { env, onForeignTarget });

  expect(onForeignTarget).not.toHaveBeenCalled();
  expect(targets.map(({ agentId }) => agentId)).toEqual(["local"]);
});

it("checks a folder that is set again once, as its owner, when Doctor finishes", async () => {
  const { env, folder } = await formerFolder();
  const cfg = config({ scribe: { agentDir: folder } });
  const onAgentInspection = vi.fn();

  await assertOpenClawDatabasesReady({
    env,
    config: cfg,
    operation: "doctor",
    configuredAgentDatabaseTargets: resolveConfiguredAgentDatabaseTargets(cfg, { env }),
    onAgentInspection,
  });

  expect(onAgentInspection).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ schemaInspectionCount: 1 }),
  );
});

it("still refuses one folder that two agents are set to use", async () => {
  const { env, folder } = await formerFolder();
  const cfg = config({ scribe: { agentDir: folder }, writer: { agentDir: folder } });

  await expect(
    assertOpenClawDatabasesReady({
      env,
      config: cfg,
      operation: "doctor",
      configuredAgentDatabaseTargets: resolveConfiguredAgentDatabaseTargets(cfg, { env }),
    }),
  ).rejects.toThrow("belongs to agent scribe");
});
