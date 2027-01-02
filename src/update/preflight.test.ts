import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as runtimePaths from "../daemon/runtime-paths.js";
import * as serviceAccounts from "../daemon/systemd-service-account-command.js";
import * as processExec from "../process/exec.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { CONTENT_VERSION_KEY } from "../state/openclaw-state-db-schema-version.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { preflight } from "./preflight.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("admits the free space advertised by its refusal", async () => {
  await withOpenClawTestState({ label: "update-preflight-space" }, async ({ root, env }) => {
    const params = {
      runningRoot: root,
      prefix: root,
      target: { kind: "package" as const, spec: "openclaw@1", version: "1" },
      env,
    };
    const refusal = await preflight({ ...params, statfs: async () => ({ bavail: 0, bsize: 1 }) });
    expect(refusal.ok).toBe(false);
    if (refusal.ok) {
      throw new Error("Expected a disk-space refusal");
    }
    const amount = refusal.message.match(/([\d.]+) GB/);
    const gigabytes = amount?.[1];
    expect(gigabytes).toBeDefined();
    if (!gigabytes) {
      throw new Error("Expected a free-space amount in GB");
    }
    const bytes = Number(gigabytes) * 1_000_000_000;
    expect(
      await preflight({ ...params, statfs: async () => ({ bavail: bytes, bsize: 1 }) }),
    ).toEqual({
      ok: true,
    });
  });
});

it.each([
  { install: "npm-global/openclaw", nixMode: undefined, managed: false },
  { install: "npm-global/openclaw", nixMode: "1", managed: true },
  { install: "nix/store/abc-openclaw", nixMode: undefined, managed: true },
])("checks Nix ownership in a Nix shell: $install $nixMode", async ({ install, ...nix }) => {
  await withOpenClawTestState({ label: "update-preflight-nix" }, async ({ root }) => {
    const runningRoot = path.join(root, install);
    await fs.mkdir(runningRoot, { recursive: true });
    const result = await preflight({
      runningRoot,
      prefix: root,
      target: { kind: "package", spec: "openclaw@1", version: "1" },
      env: { ...process.env, IN_NIX_SHELL: "impure", OPENCLAW_NIX_MODE: nix.nixMode },
      statfs: async () => ({ bavail: 2_000_000_000, bsize: 1 }),
    });
    expect(result).toMatchObject(nix.managed ? { ok: false, reason: "nix-install" } : { ok: true });
  });
});

it.each(["supported", "unsupported"] as const)(
  "checks Bun capabilities (%s), not the target's Node engine",
  async (status) => {
    await withOpenClawTestState({ label: "update-preflight-bun" }, async (state) => {
      vi.spyOn(runtimePaths, "resolveBunRuntimeInfo").mockResolvedValue({
        status,
        version: "1.4.5",
        sqliteVersion: status === "supported" ? "3.51.3" : "3.50.0",
        nodeSharedSqlite: false,
        sqliteProbe: { available: true, version: "3.51.3", text: true, blob: true, json: true },
      });
      const result = await preflight({
        runningRoot: state.root,
        target: {
          kind: "package",
          spec: "openclaw@2026.11.21",
          version: "2026.11.21",
          engines: { node: ">=999" },
        },
        prefix: state.root,
        node: path.join(state.root, "bun"),
        statfs: async () => ({ bavail: 2_000_000_000, bsize: 1 }),
      });
      expect(result).toMatchObject(
        status === "supported" ? { ok: true } : { ok: false, reason: "bun-runtime-unsupported" },
      );
      if (!result.ok) {
        expect(result.message).toContain("Bun 1.4.4+ with WAL-reset-safe node:sqlite is required.");
      }
    });
  },
);

it("accepts a package without a known Node requirement, with no npm lookup", async () => {
  await withOpenClawTestState({ label: "update-preflight-engines" }, async (state) => {
    const run = vi.spyOn(processExec, "runCommandWithTimeout").mockResolvedValue({
      code: 0,
      stdout: "v26.1.0",
      stderr: "",
      signal: null,
      killed: false,
      termination: "exit",
    });
    const result = await preflight({
      runningRoot: state.root,
      target: { kind: "package", spec: "openclaw@2026.11.21", version: "2026.11.21" },
      prefix: state.root,
      node: path.join(state.root, "node"),
      statfs: async () => ({ bavail: 2_000_000_000, bsize: 1 }),
    });
    expect(result).toEqual({ ok: true });
    expect(run.mock.calls.flatMap(([argv]) => argv)).not.toContain("view");
  });
});

it("names the Node check, not the install folder, when the service's Node cannot start", async () => {
  await withOpenClawTestState({ label: "update-preflight-node" }, async (state) => {
    const result = await preflight({
      runningRoot: state.root,
      target: { kind: "package", spec: "openclaw@2026.11.21", version: "2026.11.21" },
      prefix: state.root,
      node: path.join(state.root, "removed-node"),
      statfs: async () => ({ bavail: 2_000_000_000, bsize: 1 }),
    });
    expect(result).toMatchObject({ ok: false, reason: "node-engine-mismatch" });
  });
});

it.each<{
  label: string;
  owner: number;
  caller?: number;
  code?: string;
  outside?: boolean;
  home?: "root" | "prefix" | "missing";
  unknown?: boolean;
  symlinks?: boolean;
  missing?: boolean;
  inaccessible?: boolean;
  windows?: boolean;
  advice: "package" | "openclaw" | "uid 2000" | "readonly" | "generic" | "original";
}>([
  { label: "root-owned home prefix", owner: 0, advice: "package" },
  { label: "EPERM home prefix", owner: 0, code: "EPERM", advice: "package" },
  { label: "service-owned system prefix", owner: 2000, outside: true, advice: "openclaw" },
  { label: "service-owned home prefix", owner: 2000, advice: "openclaw" },
  {
    label: "unknown service account",
    owner: 2000,
    outside: true,
    unknown: true,
    advice: "uid 2000",
  },
  { label: "root-owned system prefix", owner: 0, outside: true, advice: "package" },
  { label: "root home", owner: 0, home: "root", advice: "package" },
  { label: "prefix equals home", owner: 0, home: "prefix", advice: "package" },
  { label: "missing home", owner: 0, home: "missing", advice: "package" },
  { label: "already-owned prefix", owner: 1000, advice: "generic" },
  { label: "root caller", owner: 0, caller: 0, outside: true, advice: "generic" },
  { label: "root caller with another owner", owner: 2000, caller: 0, advice: "generic" },
  { label: "read-only mount", owner: 0, code: "EROFS", advice: "readonly" },
  { label: "symlinked home and prefix", owner: 0, symlinks: true, advice: "package" },
  { label: "missing prefix", owner: 0, missing: true, advice: "package" },
  { label: "untraversable prefix", owner: 0, inaccessible: true, advice: "original" },
  { label: "Windows system prefix", owner: 0, outside: true, windows: true, advice: "generic" },
])("reports safe ownership guidance: $label", async (test) => {
  await withOpenClawTestState({ label: "update-preflight-owner" }, async (state) => {
    const home = state.home;
    const directory = path.join(test.outside ? state.root : home, "user's install");
    await fs.mkdir(directory);
    const resolved = await fs.realpath(directory);
    let prefix = test.missing ? path.join(directory, "missing") : directory;
    let homedir = home;
    if (test.home === "root") {
      homedir = path.parse(home).root;
    } else if (test.home === "prefix") {
      homedir = directory;
    } else if (test.home === "missing") {
      homedir = path.join(home, "missing");
    }
    if (test.symlinks) {
      homedir = path.join(state.root, "home-link");
      prefix = path.join(state.root, "prefix-link");
      await fs.symlink(home, homedir, "junction");
      await fs.symlink(directory, prefix, "junction");
    }
    const callerUid = test.caller ?? 1000;
    vi.spyOn(os, "userInfo").mockReturnValue({
      uid: callerUid,
      gid: callerUid,
      username: "domain\\update user",
      homedir: test.outside && test.owner !== 0 ? path.join(home, "missing") : homedir,
      shell: "/bin/sh",
    });
    const stat = await fs.stat(directory);
    const originalStat = fs.stat.bind(fs);
    vi.spyOn(fs, "stat").mockImplementation(async (file) =>
      file === resolved
        ? Object.assign(stat, { uid: test.owner, mode: 0o40555 })
        : originalStat(file),
    );
    const lookup = vi.spyOn(serviceAccounts, "resolveServiceAccountName");
    if (test.unknown) {
      lookup.mockRejectedValue(new Error("no account"));
    } else {
      lookup.mockResolvedValue(test.owner === 0 ? "root" : "openclaw");
    }
    const manual =
      "Retry the same update from the account that runs OpenClaw, or ask an administrator to give domain\\update user write access.";
    const access = fs.access.bind(fs);
    const error = Object.assign(new Error("permission denied"), { code: test.code ?? "EACCES" });
    vi.spyOn(fs, "access").mockImplementation(async (file, mode) => {
      if (
        (test.inaccessible || mode === constants.W_OK) &&
        (file === prefix || file === directory)
      ) {
        throw error;
      }
      return access(file, mode);
    });
    vi.stubGlobal("process", { ...process, platform: test.windows ? "win32" : "linux" });
    const result = await preflight({
      runningRoot: state.root,
      target: { kind: "package", spec: "openclaw@2026.11.21", version: "2026.11.21" },
      prefix,
    });
    const messages = {
      openclaw: `'${resolved}' is owned by openclaw. ${manual}`,
      "uid 2000": `'${resolved}' is owned by uid 2000. ${manual}`,
      package: `'${resolved}' is owned by root and is not writable by domain\\update user. Ask an administrator to grant this account write access to the target package directory, then retry.`,
      readonly: `'${resolved}' is on a read-only filesystem.`,
      generic: `'${resolved}' is not writable; check its permissions or read-only filesystem.`,
      original: "permission denied",
    };
    expect(result).toEqual({
      ok: false,
      reason: "prefix-not-writable",
      message: messages[test.advice],
    });
    if (test.windows || test.caller === 0 || test.owner === 1000) {
      expect(lookup).not.toHaveBeenCalled();
    }
  });
});

it.each([
  '{"agents":{"defaults":{"heartbeat":{"every":"30m"}}}}',
  '{"tools":{"web":{"x_search":{}}}}',
])("admits supported legacy config %s for Doctor to migrate", async (raw) => {
  await withOpenClawTestState({ label: "legacy-config" }, async ({ root, env, configPath }) => {
    await fs.writeFile(configPath, raw);
    const schemaVersions = {
      state: OPENCLAW_STATE_SCHEMA_VERSION,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION,
    };
    const target = { kind: "package" as const, spec: "openclaw@1", version: "1", schemaVersions };
    const statfs = async () => ({ bavail: 2_000_000_000, bsize: 1 });
    const result = await preflight({ runningRoot: root, target, prefix: root, env, statfs });
    expect(result).toEqual({ ok: true });
    expect(await fs.readFile(configPath, "utf8")).toBe(raw);
  });
});

it.each([
  [
    "invalid-config",
    "configuration is invalid",
    '{"tools":{"web":{"x_search":{"unknownSetting":true}}}}',
  ],
  ["config-read-failed", "configuration could not be read", null],
])("preserves %s during schema preflight", async (reason, detail, raw) => {
  await withOpenClawTestState({ label: reason }, async ({ root, env, configPath }) => {
    await (raw ? fs.writeFile(configPath, raw) : fs.mkdir(configPath));
    const schemaVersions = { state: 1, agent: 1 };
    const target = { kind: "package" as const, spec: "openclaw@1", version: "1", schemaVersions };
    const result = await preflight({ runningRoot: root, target, prefix: root, env });
    expect(result).toMatchObject({ ok: false, reason, message: expect.stringContaining(detail) });
  });
});

const olderState = OPENCLAW_STATE_SCHEMA_VERSION - 1;
const olderAgent = OPENCLAW_AGENT_SCHEMA_VERSION - 1;
const futureStateVersion =
  Math.max(OPENCLAW_STATE_SCHEMA_VERSION, WITHDRAWN_STATE_SCHEMA_VERSION) + 1;

it.each([
  { name: "both readable", state: olderState, agent: olderAgent, needs: undefined },
  {
    name: "state from a newer build, so no agent was checked",
    state: olderState,
    stateVersion: futureStateVersion,
    agent: OPENCLAW_AGENT_SCHEMA_VERSION,
    needs: `state schema ${futureStateVersion}.`,
  },
  {
    name: "state readable, but its agent list is not",
    state: olderState,
    agent: OPENCLAW_AGENT_SCHEMA_VERSION,
    breakAgentList: true,
    needs: `state schema ${OPENCLAW_STATE_SCHEMA_VERSION}.`,
  },
  {
    name: "agent too new",
    state: olderState,
    agent: OPENCLAW_AGENT_SCHEMA_VERSION,
    needs: `agent schema ${OPENCLAW_AGENT_SCHEMA_VERSION}.`,
  },
  {
    name: "state too new",
    state: OPENCLAW_STATE_SCHEMA_VERSION,
    agent: olderAgent,
    needs: `state schema ${OPENCLAW_STATE_SCHEMA_VERSION}.`,
  },
  {
    name: "agent minimum missing",
    state: olderState,
    agent: null,
    needs: `agent schema ${OPENCLAW_AGENT_SCHEMA_VERSION}.`,
  },
  {
    name: "state minimum missing",
    state: null,
    agent: olderAgent,
    needs: `state schema ${OPENCLAW_STATE_SCHEMA_VERSION}.`,
  },
  {
    name: "state minimum unreadable",
    state: OPENCLAW_STATE_SCHEMA_VERSION + 1,
    agent: olderAgent,
    needs: `state schema ${OPENCLAW_STATE_SCHEMA_VERSION}.`,
  },
])(
  "decides an older target by the minimum reader: $name",
  async ({ state, agent, needs, breakAgentList, stateVersion = OPENCLAW_STATE_SCHEMA_VERSION }) => {
    await withOpenClawTestState({ label: "older-target" }, async ({ root, env, configPath }) => {
      await fs.writeFile(configPath, '{"agents":{"entries":{"main":{}}}}');
      openOpenClawAgentDatabase({ agentId: "main", env })
        .db.prepare("UPDATE schema_meta SET min_reader = ? WHERE meta_key = 'primary'")
        .run(agent);
      const stateDb = openOpenClawStateDatabase({ env }).db;
      const columns = stateDb.prepare("PRAGMA table_info(config_machine_state)").all();
      if (!columns.some((column) => (column as { name: string }).name === "min_reader")) {
        stateDb.exec("ALTER TABLE config_machine_state ADD COLUMN min_reader INTEGER");
      }
      stateDb
        .prepare(
          `INSERT INTO config_machine_state (state_key, value_json, updated_at_ms, min_reader)
         VALUES (?, ?, 1, ?) ON CONFLICT(state_key) DO UPDATE
           SET value_json = excluded.value_json, min_reader = excluded.min_reader`,
        )
        .run(CONTENT_VERSION_KEY, String(stateVersion), state);
      stateDb.exec(`PRAGMA user_version = ${stateVersion}`);
      if (breakAgentList) {
        stateDb.exec("ALTER TABLE agent_databases RENAME COLUMN path TO broken_path");
      }
      closeOpenClawAgentDatabasesForTest();
      closeOpenClawStateDatabaseForTest();
      const schemaVersions = { state: olderState, agent: olderAgent };
      const target = { kind: "package" as const, spec: "openclaw@1", version: "1", schemaVersions };
      const statfs = async () => ({ bavail: 2_000_000_000, bsize: 1 });
      const result = await preflight({ runningRoot: root, target, prefix: root, env, statfs });
      if (needs === undefined) {
        expect(result).toEqual({ ok: true });
      } else {
        expect(result).toMatchObject({
          ok: false,
          reason: "database-schema-preflight",
          message: expect.stringContaining(`a version that supports at least ${needs}`),
        });
      }
    });
  },
);
