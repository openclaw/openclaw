import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { normalizeAgentIdSelectorStrict } from "../../routing/session-key.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import {
  resolveAgentSessionStoreTargets as selectAgentStores,
  resolveConfiguredAgentDatabaseCandidatePaths as databaseCandidates,
  resolveConfiguredAgentDatabaseTargets as databaseTargets,
  resolveSessionStoreTargets as selectStores,
} from "./targets.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
it.each([
  ["default", undefined],
  ["template", "{agentId}/sessions.json"],
  ["fixed", "fixed/sessions.json"],
  ["shared", "fixed/shared.sqlite"],
] as const)("selects one database owner without changing %s store ownership", (layout, store) => {
  const root = tempDirs.make("configured-database-selection-");
  const env = { OPENCLAW_STATE_DIR: root };
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: { first: {}, second: {} },
      defaults: { sessionStore: { agentId: "first" } },
    },
    acp: { allowedAgents: ["acp-only"] },
    ...(store ? { session: { store: path.join(root, store) } } : {}),
  };
  const ids = ["first", "second", "openclaw", "crestodian"];
  if (layout === "default") {
    ids.push("acp-only");
  }
  const expected = ids.map((agentId) => ({
    agentId,
    path: path.join(root, "agents", agentId, "agent", "openclaw-agent.sqlite"),
  }));
  const configured: Record<string, string> =
    layout === "shared"
      ? { first: "shared.sqlite" }
      : {
          first: "openclaw-agent.sqlite",
          second: "openclaw-agent.second.sqlite",
          "acp-only": "openclaw-agent.acp-only.sqlite",
        };
  if (layout !== "default") {
    expected.unshift(
      ...Object.entries(configured).map(([agentId, filename]) => ({
        agentId,
        path: path.join(root, layout === "template" ? agentId : "fixed", filename),
      })),
    );
  }
  const all = databaseTargets(cfg, { env, registeredDatabases: [] });
  expect(all).toHaveLength(expected.length);
  expect(all).toEqual(expect.arrayContaining(expected));
  for (const agentId of ["first", "second", "acp-only", "openclaw", "crestodian", "missing"]) {
    expect(databaseTargets(cfg, { env, registeredDatabases: [], agentId })).toEqual(
      expected.filter((target) => target.agentId === agentId),
    );
  }
});

it("resolves reserved startup targets without probing their files", () => {
  const root = tempDirs.make("system-database-targets-");
  const env = { OPENCLAW_STATE_DIR: root };
  const cfg = { agents: { entries: { main: {} } } };
  const dbPath = path.join(root, "agents", "openclaw", "agent", "openclaw-agent.sqlite");
  const options = { env, registeredDatabases: [], agentId: "openclaw" };
  using lstat = vi.spyOn(fs, "lstatSync");
  using stat = vi.spyOn(fs, "statSync");
  using realpath = vi.spyOn(fs.realpathSync, "native");

  expect(databaseCandidates(cfg, { env })).toContain(dbPath);
  expect(databaseTargets(cfg, options)).toEqual([{ agentId: "openclaw", path: dbPath }]);
  for (const probe of [lstat, stat, realpath]) {
    expect(probe.mock.calls.filter(([pathname]) => pathname === dbPath)).toEqual([]);
  }
});

it.each([
  ["agent", ""],
  ["store", ""],
  ["store", "   "],
] as const)("rejects blank --%s (%j) instead of defaulting", (option, value) => {
  expect(() => selectStores({}, { [option]: value })).toThrow(`--${option} must not be blank`);
});

it.each(["客服", "---", "🚀", "work 中文"] as const)(
  "rejects unrepresentable or partially rewritten --agent (%j) instead of targeting a different agent",
  (invalidAgent) => {
    const root = tempDirs.make("unrepresentable-agent-");
    const env = { OPENCLAW_STATE_DIR: root };
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {}, work: {} } },
    };
    const mainStore = path.join(root, "agents", "main", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(mainStore), { recursive: true });
    fs.writeFileSync(mainStore, "{}");

    expect(selectAgentStores(cfg, "main", { env })).toEqual([
      { agentId: "main", storePath: mainStore },
    ]);
    expect(databaseTargets(cfg, { env, registeredDatabases: [], agentId: "main" })).toEqual([
      {
        agentId: "main",
        path: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
      },
    ]);

    expect(() => selectStores(cfg, { agent: invalidAgent }, { env })).toThrow(
      `Unknown agent id "${invalidAgent}"`,
    );
    expect(() => selectStores(cfg, { agent: invalidAgent, store: mainStore }, { env })).toThrow(
      `Unknown agent id "${invalidAgent}"`,
    );
    expect(selectAgentStores(cfg, invalidAgent, { env })).toEqual([]);
    expect(databaseTargets(cfg, { env, registeredDatabases: [], agentId: invalidAgent })).toEqual(
      [],
    );
  },
);

it("does not alias unrepresentable on-disk agent directories to main during discovery", () => {
  const root = tempDirs.make("unrepresentable-disk-dir-");
  const env = { OPENCLAW_STATE_DIR: root };
  const cfg: OpenClawConfig = {
    agents: { entries: { work: {} } },
  };
  const invalidDirStore = path.join(root, "agents", "---", "sessions", "sessions.json");
  fs.mkdirSync(path.dirname(invalidDirStore), { recursive: true });
  fs.writeFileSync(invalidDirStore, "{}");

  expect(selectAgentStores(cfg, "main", { env })).toEqual([]);
});

it("still normalizes valid mixed-case ASCII --agent ids", () => {
  const root = tempDirs.make("mixed-case-agent-");
  const env = { OPENCLAW_STATE_DIR: root };
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {}, work: {} } },
  };
  expect(selectStores(cfg, { agent: "WORK" }, { env })).toEqual([
    {
      agentId: "work",
      storePath: path.join(root, "agents", "work", "sessions", "sessions.json"),
    },
  ]);
});

it.each(["", "---", "ops 中文", "K", "../../etc/evil", "a".repeat(65)])(
  "refuses to select a rewritten agent id %j",
  (value) => {
    expect(normalizeAgentIdSelectorStrict(value).ok).toBe(false);
  },
);
it("selects an existing agent after ASCII case folding and trimming", () => {
  expect(normalizeAgentIdSelectorStrict("  OPS  ")).toEqual({ ok: true, value: "ops" });
});
