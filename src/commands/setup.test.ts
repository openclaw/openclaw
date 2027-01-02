import fs from "node:fs/promises";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { loadAgentIdentityFromWorkspaceAsync } from "../agents/identity-file.js";
import { writeFixtureJson } from "../cli/cli-fixtures.test-support.js";
import { expectedCliError } from "../cli/expected-cli-error.js";
import * as installation from "../cli/install-completeness.js";
import * as stateOwner from "../cli/local-state-owner.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { replaceConfigFile } from "../config/mutate.js";
import type { OpenClawConfig } from "../config/types.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import { setupCommand } from "./setup.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

function setupFixture(home: string) {
  const configDir = path.join(home, ".openclaw");
  const configPath = path.join(configDir, "openclaw.json");
  const write = async (file: string, value: unknown) => {
    const raw = JSON.stringify(value);
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(file, raw);
    return raw;
  };
  return {
    runtime: createTestRuntime(),
    configDir,
    configPath,
    writeConfig: (config: unknown) => write(configPath, config),
    readConfig: () => fs.readFile(configPath, "utf8"),
    writeInclude: async (name: string, value: unknown) => {
      const file = path.join(configDir, name);
      await write(file, value);
      return () => fs.readFile(file, "utf8");
    },
  };
}

function withSetupHome(
  run: (home: string, fixture: ReturnType<typeof setupFixture>) => Promise<void>,
) {
  return withTempHome((home) => run(home, setupFixture(home)), {
    env: { OPENCLAW_CONFIG_PATH: (home) => path.join(home, ".openclaw", "openclaw.json") },
  });
}

async function observeSetupOwners() {
  const [config, workspace, sessions] = await Promise.all([
    import("../config/config.js"),
    import("../agents/workspace.js"),
    import("../config/sessions.js"),
  ]);
  return {
    replaceConfigFile: vi.spyOn(config, "replaceConfigFile"),
    ensureAgentWorkspace: vi.spyOn(workspace, "ensureAgentWorkspace"),
    resolveSessionTranscriptsDir: vi.spyOn(sessions, "resolveSessionTranscriptsDirForAgent"),
    mkdir: vi.spyOn(fs, "mkdir"),
  };
}

function expectNoSetupEffects(
  effects: Awaited<ReturnType<typeof observeSetupOwners>>,
  home: string,
) {
  expect(effects.replaceConfigFile).not.toHaveBeenCalled();
  expect(effects.ensureAgentWorkspace).not.toHaveBeenCalled();
  expect(effects.resolveSessionTranscriptsDir).not.toHaveBeenCalled();
  expect(
    effects.mkdir.mock.calls.filter(
      ([dir]) => dir === path.join(home, ".openclaw", "agents", "main", "sessions"),
    ),
  ).toEqual([]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("setupCommand", () => {
  it("reports the missing npx helper before acquiring the offline setup lock", async () => {
    await withSetupHome(async (home, { runtime, writeConfig, readConfig }) => {
      const original = await writeConfig({ gateway: { mode: "local" } });
      const missing = expectedCliError("npm cache npx rm 3f9c1a2b4d5e6789");
      vi.spyOn(installation, "assertNpxSetupReady").mockRejectedValue(missing);
      const acquire = vi
        .spyOn(gatewayLock, "acquireGatewayLock")
        .mockRejectedValue(
          new gatewayLock.GatewayLockError("native fs-safe helper is unavailable"),
        );
      const effects = await observeSetupOwners();

      await expect(setupCommand(undefined, runtime)).rejects.toBe(missing);

      expect(acquire).not.toHaveBeenCalled();
      expect(await readConfig()).toBe(original);
      expectNoSetupEffects(effects, home);
    });
  });

  it("routes baseline setup to the running Gateway without checking the local helper", async () => {
    await withSetupHome(async (home, { runtime, configPath, writeConfig, readConfig }) => {
      const original = await writeConfig({
        agents: { defaults: { workspace: path.join(home, "ws") }, entries: { main: {} } },
        gateway: { mode: "local" },
      });
      const check = vi
        .spyOn(installation, "assertNpxSetupReady")
        .mockRejectedValue(new Error("missing helper"));
      vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue({
        pid: process.pid,
        ownerId: "setup-owner",
        createdAt: new Date().toISOString(),
        port: 18789,
      });
      const request = vi
        .spyOn(await import("../gateway/call.js"), "callGateway")
        .mockResolvedValue({ path: configPath });

      await setupCommand(undefined, runtime);

      expect(request).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ method: "config.get", localPortOverride: 18789 }),
      );
      expect(check).not.toHaveBeenCalled();
      expect(await readConfig()).toBe(original);
    });
  });

  it.each([false, true])(
    "creates a missing link target only for the first agent (nested: %s)",
    async (nested) => {
      await withSetupHome(async (home, { runtime, readConfig }) => {
        const linkType = process.platform === "win32" ? "junction" : "dir";
        const target = path.join(home, "target");
        const alias = path.join(home, "alias");
        await fs.symlink(target, alias, linkType);
        const workspace = nested ? path.join(alias, "child") : alias;
        await setupCommand({ workspace }, runtime);
        expect(runtime.exit).not.toHaveBeenCalled();
        const expected = nested ? path.join(target, "child") : target;
        expect(await fs.realpath(workspace)).toBe(await fs.realpath(expected));
        const original = await readConfig();
        expect(JSON.parse(original)).toMatchObject({ agents: { defaults: { workspace } } });

        const missing = path.join(home, "missing");
        await fs.symlink(path.join(home, "absent"), missing, linkType);
        const owner = vi.spyOn(stateOwner, "runWithLocalStateOwner");
        await setupCommand({ workspace: nested ? path.join(missing, "child") : missing }, runtime);
        expect(runtime.exit).toHaveBeenCalledWith(1);
        expect(owner).not.toHaveBeenCalled();
        expect(await readConfig()).toBe(original);
      });
    },
  );

  it.each([
    { nested: false, json: false },
    { nested: true, json: true },
  ])("rejects an impossible workspace before setup (nested: $nested)", async ({ nested, json }) => {
    await withSetupHome(async (home, { runtime, writeConfig, readConfig }) => {
      const blocker = path.join(home, "blocker");
      await fs.writeFile(blocker, "");
      const workspace = nested ? path.join(blocker, "nested") : blocker;
      const original = await writeConfig({ gateway: { mode: "local" } });
      const owner = vi.spyOn(stateOwner, "runWithLocalStateOwner");

      await setupCommand({ workspace, json }, runtime);

      expect(runtime.exit).toHaveBeenCalledWith(1);
      const message = expect.stringContaining(`Invalid --workspace: "${blocker}"`);
      expect(runtime.error).toHaveBeenCalledWith(message);
      if (json) {
        expect(JSON.parse(String(runtime.log.mock.calls[0]?.[0]))).toMatchObject({
          ok: false,
          phase: "options",
          error: { type: "cli_error", message },
        });
      }
      expect(owner).not.toHaveBeenCalled();
      expect(await readConfig()).toBe(original);
    });
  });

  it.each([
    { prior: "previous", shared: "previous", selection: "./notes", separate: false },
    { prior: "./notes", shared: "shared", selection: "./notes", separate: true },
    { prior: "./notes", shared: "notes", selection: "absolute", separate: false },
    { prior: "absolute", shared: "shared", selection: "alternate", separate: true },
  ])(
    "anchors $selection with agent $prior and shared $shared",
    async ({ prior, shared, selection, separate }) => {
      await withSetupHome(async (home, { runtime, writeConfig, readConfig }) => {
        const expected = path.join(home, "notes");
        const workspace = prior === "absolute" ? expected : prior;
        const picked =
          selection === "absolute"
            ? expected
            : selection === "alternate"
              ? home + path.sep + "." + path.sep + "notes"
              : selection;
        const root = separate ? path.join(home, shared) : shared;
        await writeConfig({
          agents: {
            ownership: "explicit",
            defaults: { workspace: root, systemAgent: { agentId: "ops" } },
            entries: { ops: { workspace }, support: {} },
          },
        });
        await withUserPathBaseDirectory(home, () => setupCommand({ workspace: picked }, runtime));
        expect(runtime.error.mock.calls).toEqual([]);
        expect(JSON.parse(await readConfig()).agents).toMatchObject({
          defaults: { workspace: separate ? root : expected },
          entries: {
            ops: { workspace: separate && selection === "alternate" ? picked : expected },
          },
        });
        const other = path.join(home, "other");
        await withUserPathBaseDirectory(other, () => setupCommand({ json: true }, runtime));
        expect(JSON.parse(String(runtime.log.mock.calls.at(-1)?.[0]))).toMatchObject({
          configStatus: "unchanged",
          workspaceDir: expected,
        });
        await expect(fs.stat(path.join(other, "notes"))).rejects.toMatchObject({ code: "ENOENT" });
      });
    },
  );

  it.each(["project ", "${UNSET_PROJECT:-other}"])(
    "rejects a workspace that would resolve differently when read back (%s)",
    async (folder) => {
      await withSetupHome(async (home, { runtime, writeConfig, readConfig }) => {
        const original = await writeConfig({ gateway: { mode: "local" } });
        const owner = vi.spyOn(stateOwner, "runWithLocalStateOwner");
        await withUserPathBaseDirectory(path.join(home, folder), () =>
          setupCommand({ workspace: ".", json: true }, runtime),
        );
        expect(owner).not.toHaveBeenCalled();
        expect(runtime.exit).toHaveBeenCalledWith(1);
        expect(JSON.parse(String(runtime.log.mock.calls[0]?.[0]))).toMatchObject({
          ok: false,
          phase: "options",
          message: expect.stringContaining("Invalid --workspace"),
        });
        expect(await readConfig()).toBe(original);
      });
    },
  );

  it("keeps the working config when workspace creation fails", async () => {
    await withSetupHome(async (home, { runtime, writeConfig, readConfig }) => {
      const prior = { workspace: path.join(home, "working") };
      const original = await writeConfig({ agents: { defaults: prior, entries: { main: prior } } });
      const workspace = path.join(home, "denied");
      const mkdir = fs.mkdir;
      vi.spyOn(fs, "mkdir").mockImplementation(async (dir, options) => {
        if (dir === workspace) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        return mkdir(dir, options);
      });

      await expect(setupCommand({ workspace }, runtime)).rejects.toMatchObject({ code: "EACCES" });
      expect(await readConfig()).toBe(original);
    });
  });

  it.each([
    { json: false, skipBootstrap: false },
    { json: true, skipBootstrap: false },
    { json: true, skipBootstrap: true },
  ])(
    "initializes local setup (json: $json, skipBootstrap: $skipBootstrap)",
    async ({ json, skipBootstrap }) => {
      await withSetupHome(async (home, { runtime, configPath }) => {
        const workspace = path.join(home, ".openclaw", "workspace");

        await setupCommand({ workspace, json, skipBootstrap }, runtime);
        const raw = JSON.parse(await fs.readFile(configPath, "utf-8")) as OpenClawConfig;

        expect(raw).toMatchObject({
          agents: { defaults: { workspace }, entries: { main: {} } },
          gateway: { mode: "local" },
        });
        expect(raw.agents?.entries?.main).not.toHaveProperty("name");
        expect(raw.agents?.entries?.main).not.toHaveProperty("identity");
        expect(raw.messages?.queue).toBeUndefined();
        const snapshot = await readConfigFileSnapshot();
        expect(snapshot.valid).toBe(true);
        expect(snapshot.sourceConfig.messages?.queue).toBeUndefined();
        expect(snapshot.runtimeConfig.messages?.queue).toMatchObject({
          allowCollaborativeSteering: true,
        });
        if (json) {
          expect(runtime.log).toHaveBeenCalledOnce();
          expect(JSON.parse(String(runtime.log.mock.calls[0]?.[0]))).toEqual({
            ok: true,
            configPath,
            configStatus: "created",
            workspaceDir: workspace,
            sessionsDir: path.join(home, ".openclaw", "agents", "main", "sessions"),
            starterFiles: skipBootstrap ? "skipped" : "first-conversation",
          });
        }
        expect(await fs.readdir(workspace)).toEqual([]);
      });
    },
  );

  it.each([false, true])(
    "preserves an included skip-bootstrap leaf (value: %s)",
    async (skipBootstrap) => {
      await withSetupHome(async (home, { runtime, writeConfig, readConfig, writeInclude }) => {
        const workspace = path.join(home, "workspace");
        const rootRaw = await writeConfig({
          agents: {
            defaults: { workspace, skipBootstrap: { $include: "./skip-bootstrap.json" } },
            entries: { ops: {} },
          },
          gateway: { mode: "local" },
        });
        const readInclude = await writeInclude("skip-bootstrap.json", skipBootstrap);

        const setup = setupCommand({ skipBootstrap: true }, runtime);
        if (skipBootstrap) {
          await setup;
          expect(await fs.readdir(workspace)).toEqual([]);
        } else {
          await expect(setup).rejects.toThrow("Edit the included file directly");
          await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(await readConfig()).toBe(rootRaw);
        expect(await readInclude()).toBe(JSON.stringify(skipBootstrap));
      });
    },
  );

  it.each([
    { scope: "root", skip: false, changeWorkspace: false, missingGateway: true },
    { scope: "defaults", skip: false, changeWorkspace: true, missingGateway: false },
  ])(
    "keeps $scope includes while skipping bootstrap (workspace: $changeWorkspace, gateway missing: $missingGateway)",
    async ({ scope, skip, changeWorkspace, missingGateway }) => {
      await withSetupHome(async (home, { runtime, writeConfig, readConfig, writeInclude }) => {
        const oldWorkspace = path.join(home, "old-workspace");
        const nextWorkspace = path.join(home, "next-workspace");
        const defaults = { workspace: oldWorkspace, skipBootstrap: skip, thinkingDefault: "low" };
        const agents = { defaults, entries: { ops: {} } };
        const gateway = missingGateway ? {} : { mode: "local" };
        const include = { $include: "./agents.json" };
        const included = scope === "root" ? { agents, gateway } : defaults;
        const authored =
          scope === "root"
            ? include
            : {
                agents: { defaults: include, entries: agents.entries },
                gateway,
              };
        const includedRaw = JSON.stringify(included);
        await writeConfig(authored);
        const readInclude = await writeInclude("agents.json", included);

        const options = {
          skipBootstrap: true,
          ...(changeWorkspace ? { workspace: nextWorkspace } : {}),
        };
        await setupCommand(options, runtime);

        const raw = await readConfig();
        const root = JSON.parse(raw);
        const directive = scope === "root" ? root : root.agents.defaults;
        expect(directive.$include).toBe("./agents.json");
        expect(root.agents?.defaults?.skipBootstrap).toBe(true);
        expect(root.agents.defaults.workspace).toBe(changeWorkspace ? nextWorkspace : undefined);
        expect(root.agents.entries).toEqual(scope === "defaults" ? agents.entries : undefined);
        expect(root.agents.defaults.thinkingDefault).toBeUndefined();
        expect(root.gateway?.mode).toBe(
          missingGateway ? "local" : scope === "root" ? undefined : "local",
        );
        expect(await readInclude()).toBe(includedRaw);
        const workspace = changeWorkspace ? nextWorkspace : oldWorkspace;
        expect((await fs.readdir(workspace)).filter((name) => name.endsWith(".md"))).toEqual([]);

        await setupCommand(undefined, runtime);

        expect(await readConfig()).toBe(raw);
        expect(await readInclude()).toBe(includedRaw);
        expect((await fs.readdir(workspace)).filter((name) => name.endsWith(".md"))).toEqual([]);
      });
    },
  );

  it.each(["legacy-entry", "local-entry"])(
    "handles combined workspace and bootstrap ownership (%s)",
    async (scope) => {
      await withSetupHome(async (home, { runtime, writeConfig, readConfig, writeInclude }) => {
        const oldWorkspace = path.join(home, "old-workspace");
        const workspace = path.join(home, "new-workspace");
        const include = { $include: "./workspace.json" };
        const defaults = {
          skipBootstrap: false,
          ...(scope === "local-entry" ? { systemAgent: { agentId: "ops" } } : {}),
        };
        const selected = { workspace: oldWorkspace };
        const included =
          scope === "local-entry"
            ? { workspace: oldWorkspace }
            : { defaults, list: [{ id: "ops", default: true, ...selected }] };
        const rootRaw = await writeConfig({
          agents:
            scope === "local-entry"
              ? { ownership: "explicit", defaults, entries: { ops: selected, worker: include } }
              : include,
          gateway: { mode: "local" },
        });
        const includeRaw = JSON.stringify(included);
        const readInclude = await writeInclude("workspace.json", included);

        const setup = setupCommand({ workspace, skipBootstrap: true }, runtime);
        await setup;
        if (scope === "local-entry") {
          const config = JSON.parse(await readConfig());
          expect(config.agents.entries.ops.workspace).toBe(workspace);
          expect(config.agents.defaults.skipBootstrap).toBe(true);
          expect((await fs.readdir(workspace)).filter((name) => name.endsWith(".md"))).toEqual([]);
        } else {
          expect(runtime.exit).toHaveBeenCalledWith(1);
          expect(runtime.error).toHaveBeenCalledWith(
            expect.stringContaining("openclaw doctor --fix"),
          );
          expect(await readConfig()).toBe(rootRaw);
          await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(await readInclude()).toBe(includeRaw);
      });
    },
  );

  it.each([true, false])(
    "keeps other agents on the shared workspace root when moving a pinned system agent (configured: %s)",
    async (configured) => {
      await withSetupHome(async (home, { runtime, writeConfig, readConfig }) => {
        const root = configured ? path.join(home, "teams") : undefined;
        const support = root
          ? path.join(root, "support")
          : path.join(home, ".openclaw", "workspace-support");
        await fs.mkdir(support, { recursive: true });
        await fs.writeFile(
          path.join(support, "IDENTITY.md"),
          "# IDENTITY.md\n- Name: Support desk\n",
        );
        const workspace = path.join(home, "new-ops");
        await writeConfig({
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "ops" }, workspace: root },
            entries: { ops: { workspace: path.join(home, "ops") }, support: {} },
          },
          gateway: { mode: "local" },
        });

        await setupCommand({ workspace }, runtime);

        const config = JSON.parse(await readConfig()) as OpenClawConfig;
        const { agents } = config;
        expect(agents?.entries?.ops?.workspace).toBe(workspace);
        expect(agents?.defaults?.workspace).toBe(root);
        const activeSupport = resolveAgentWorkspaceDir(config, "support");
        expect(activeSupport).toBe(support);
        await expect(loadAgentIdentityFromWorkspaceAsync(activeSupport)).resolves.toMatchObject({
          name: "Support desk",
        });
      });
    },
  );

  it("persists a roster when existing setup settings already match", async () => {
    await withSetupHome(async (home, { runtime, writeConfig, readConfig }) => {
      const workspace = path.join(home, "workspace");
      await writeConfig({ agents: { defaults: { workspace } }, gateway: { mode: "local" } });

      await setupCommand(undefined, runtime);

      const config = JSON.parse(await readConfig()) as OpenClawConfig;
      expect(config.agents?.entries).toEqual({ main: {} });
    });
  });

  it.each([false, true])(
    "rejects a foreign write before the final config commit (fresh: %s)",
    async (fresh) => {
      await withSetupHome(async (home, { runtime, configDir, configPath }) => {
        const workspace = path.join(home, "custom-workspace");
        const effects = await observeSetupOwners();
        const externalRaw = `${JSON.stringify({ external: true }, null, 2)}\n`;

        await fs.mkdir(configDir, { recursive: true });
        if (!fresh) {
          await writeFixtureJson(configPath, { agents: { defaults: { workspace } } });
        }
        const sessionsDir = path.join(home, ".openclaw", "agents", "main", "sessions");
        const sessionMkdirCalls = () =>
          effects.mkdir.mock.calls.filter(([dir]) => dir === sessionsDir).length;
        const beforeFinalWrite = { workspace: 0, sessions: 0, mkdir: 0 };
        effects.replaceConfigFile.mockImplementationOnce(async (params) => {
          await fs.writeFile(configPath, externalRaw, "utf-8");
          beforeFinalWrite.workspace = effects.ensureAgentWorkspace.mock.calls.length;
          beforeFinalWrite.sessions = effects.resolveSessionTranscriptsDir.mock.calls.length;
          beforeFinalWrite.mkdir = sessionMkdirCalls();
          return await replaceConfigFile(params);
        });

        await expect(setupCommand({ workspace }, runtime)).rejects.toThrow(
          "config changed since last load",
        );

        expect(await fs.readFile(configPath, "utf-8")).toBe(externalRaw);
        expect(effects.ensureAgentWorkspace).toHaveBeenCalledTimes(beforeFinalWrite.workspace);
        expect(effects.resolveSessionTranscriptsDir).toHaveBeenCalledTimes(
          beforeFinalWrite.sessions,
        );
        expect(sessionMkdirCalls()).toBe(beforeFinalWrite.mkdir);
      });
    },
  );

  it.each([
    { label: "malformed", raw: '{ "gateway": ', json: true },
    { label: "array root", raw: "[]", json: false },
  ])("preserves $label config and stops before setup mutations", async ({ raw, json }) => {
    await withSetupHome(async (home, { runtime, configDir, configPath }) => {
      const effects = await observeSetupOwners();
      const original = Buffer.from(raw, "utf-8");
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(configPath, original);
      await setupCommand(json ? { json: true } : undefined, runtime);

      expect(runtime.exit).toHaveBeenCalledWith(1);
      if (json) {
        expect(runtime.log).toHaveBeenCalledOnce();
        const failure = JSON.parse(String(runtime.log.mock.calls[0]?.[0]));
        expect(failure).toEqual({
          ok: false,
          error: {
            type: "cli_error",
            message: "OpenClaw config is invalid: ~/.openclaw/openclaw.json",
          },
          issues: expect.arrayContaining([
            expect.objectContaining({ path: "<root>", message: expect.any(String) }),
          ]),
          repairHint: expect.stringMatching(/edit the config file.*\.last-good.*\.bak/i),
        });
        expect(failure.repairHint).not.toContain("doctor --fix");
        expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(failure.repairHint));
      } else {
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("openclaw doctor --fix"),
        );
      }
      expect(await fs.readFile(configPath)).toStrictEqual(original);
      expectNoSetupEffects(effects, home);
    });
  });

  it("names a malformed include before suggesting it be fixed", async () => {
    await withSetupHome(async (home, { runtime, configDir, writeConfig, readConfig }) => {
      const effects = await observeSetupOwners();
      const original = await writeConfig({ $include: "broken.json" });
      const included = path.join(configDir, "broken.json");
      const broken = '{ "gateway": ';
      await fs.writeFile(included, broken);
      await setupCommand(undefined, runtime);
      expect(runtime.exit).toHaveBeenCalledWith(1);
      const diagnostic = runtime.error.mock.calls.flat().join("\n");
      expect(diagnostic).toMatch(/broken\.json[\s\S]*Fix the include error/);
      expect(diagnostic).not.toContain("doctor --fix");
      expect(await readConfig()).toBe(original);
      expect(await fs.readFile(included, "utf8")).toBe(broken);
      expectNoSetupEffects(effects, home);
    });
  });

  it("gives an actionable error when baseline setup has no ambient owner", async () => {
    await withSetupHome(async (_home, { runtime, writeConfig }) => {
      const effects = await observeSetupOwners();
      const preexisting: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          entries: { "agent-a": {}, "agent-b": {} },
        },
        gateway: { mode: "local" },
      };

      await writeConfig(preexisting);

      await expect(setupCommand(undefined, runtime)).rejects.toThrow(
        "Multiple agents are configured, but baseline setup has no explicit owner. Set agents.defaults.systemAgent.agentId.",
      );
      expect(effects.ensureAgentWorkspace).not.toHaveBeenCalled();
      expect(effects.resolveSessionTranscriptsDir).not.toHaveBeenCalled();
    });
  });
});
