import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createClaudeCliBackends, testing } from "../agents/cli-backends.test-support.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { sandboxExplainCommand } from "./sandbox-explain.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-sandbox-explain-");
const workspace = path.resolve("/tmp/openclaw-agent-workspace");
const childWorkspace = "/tmp/openclaw-child-workspace";
const childCwd = `${childWorkspace}/task`;

let mockCfg: unknown = {};
type Agents = NonNullable<OpenClawConfig["agents"]>;

function config(
  sandbox: NonNullable<Agents["defaults"]>["sandbox"],
  entries: Agents["entries"],
  rest: Omit<OpenClawConfig, "agents"> = {},
  agentOptions: Pick<Agents, "ownership"> = {},
) {
  return { agents: { defaults: { sandbox }, entries, ...agentOptions }, ...rest };
}

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  getRuntimeConfig: vi.fn(() => mockCfg),
  loadConfig: vi.fn(() => mockCfg),
  captureRuntimeConfigAsyncReader: () => async () => mockCfg,
}));

async function explain(opts: Partial<Parameters<typeof sandboxExplainCommand>[0]>) {
  const logs: string[] = [];
  const log = (message: unknown) => logs.push(String(message));
  const options = { json: true, ...opts };
  await sandboxExplainCommand(options, { log, error: log, exit: vi.fn() });
  const output = logs.join("");
  return options.json ? JSON.parse(output) : stripVTControlCharacters(output);
}

describe("sandbox explain command", () => {
  const direct = "agent:builder:telegram:direct:peer";
  const slash = "telegram:slash:123";
  const unknown = "unregistered-channel:slash:123";
  const slashKey = `agent:builder:${slash}`;
  const operatorKey = "agent:builder:operator";
  it.each([
    ["canonical delivery", direct, direct, "slack", "slack", "main"],
    ["internal delivery", direct, direct, "webchat", "webchat", "main"],
    ["unknown delivery", direct, direct, "unregistered-channel", "telegram", "main"],
    ["short main", "telegram", "agent:builder:telegram", undefined, undefined, "telegram"],
    ["blank session", "   ", operatorKey, undefined, undefined, "operator"],
    ["main alias", "main", operatorKey, undefined, undefined, "operator"],
    ["unscoped slash", slash, slashKey, undefined, "telegram", "main"],
    ["scoped slash", slashKey, slashKey, undefined, "telegram", "main"],
    ["stored slash delivery", slash, slashKey, "slack", "slack", "main"],
    ["unknown alias", unknown, `agent:builder:${unknown}`, undefined, undefined, "main"],
  ] as const)(
    "reports %s through the stored session",
    async (_label, session, sessionKey, delivery, channel, mainKey) => {
      const previousRegistry = captureActivePluginRegistrySnapshot();
      try {
        setActivePluginRegistry(
          createTestRegistry(
            ["telegram", "slack"].map((id) => ({
              pluginId: id,
              plugin: createChannelTestPluginBase({ id }),
              source: "test",
            })),
          ),
        );
        await withOpenClawTestState({ label: "sandbox-explain-channel" }, async (state) => {
          const storePath = path.join(state.sessionsDir("builder"), "sessions.json");
          if (delivery) {
            await replaceSessionEntry(
              { storePath, sessionKey },
              {
                sessionId: "explain-session",
                updatedAt: 1,
                delivery: {
                  kind: "external",
                  route: { channel: delivery, target: { to: "synthetic-peer" } },
                  context: { channel: delivery, to: "synthetic-peer" },
                  origin: { provider: delivery },
                },
              },
            );
          }
          mockCfg = config(
            { mode: "off" },
            { builder: { workspace: state.workspaceDir } },
            {
              session: { store: storePath, mainKey },
              tools: { elevated: { allowFrom: { telegram: ["*"], slack: ["*"], webchat: ["*"] } } },
            },
          );
          const result = await explain({ session });
          expect(result.sessionKey).toBe(sessionKey);
          expect(result.elevated.channel).toBe(channel);
          expect(result.elevated.allowedByConfig).toBe(channel !== undefined);
          expect(result.elevated.allowFrom.global).toEqual(channel ? ["*"] : undefined);
          if (channel) {
            expect(result.fixIt).toContain(`tools.elevated.allowFrom.${channel}`);
          }
        });
      } finally {
        restoreActivePluginRegistrySnapshot(previousRegistry);
      }
    },
  );

  it("resolves the channel from a slash alias when the CLI registry has no channel plugins", async () => {
    const previousRegistry = captureActivePluginRegistrySnapshot();
    try {
      setActivePluginRegistry(createTestRegistry([]));
      await withOpenClawTestState({ label: "sandbox-explain-channel" }, async (state) => {
        const storePath = path.join(state.sessionsDir("builder"), "sessions.json");
        mockCfg = config(
          { mode: "off" },
          { builder: { workspace: state.workspaceDir } },
          {
            session: { store: storePath, mainKey: "main" },
            tools: { elevated: { allowFrom: { telegram: ["123456"] } } },
          },
        );

        const result = await explain({ session: "telegram:slash:123456" });
        expect(result.sessionKey).toBe("agent:builder:telegram:slash:123456");
        expect(result.elevated.channel).toBe("telegram");
        expect(result.elevated.allowedByConfig).toBe(true);
        expect(result.elevated.allowFrom.global).toEqual(["123456"]);
      });
    } finally {
      restoreActivePluginRegistrySnapshot(previousRegistry);
    }
  });

  it("resolves stored delivery channel when the CLI registry has no channel plugins", async () => {
    const previousRegistry = captureActivePluginRegistrySnapshot();
    try {
      setActivePluginRegistry(createTestRegistry([]));
      await withOpenClawTestState({ label: "sandbox-explain-channel" }, async (state) => {
        const storePath = path.join(state.sessionsDir("builder"), "sessions.json");
        const sessionKey = "agent:builder:main";
        await replaceSessionEntry(
          { storePath, sessionKey },
          {
            sessionId: "explain-session",
            updatedAt: 1,
            delivery: {
              kind: "external",
              route: { channel: "telegram", target: { to: "123456" } },
              context: { channel: "telegram", to: "123456" },
              origin: { provider: "telegram" },
            },
          },
        );
        mockCfg = config(
          { mode: "off" },
          { builder: { workspace: state.workspaceDir } },
          {
            session: { store: storePath, mainKey: "main" },
            tools: { elevated: { allowFrom: { telegram: ["123456"] } } },
          },
        );

        const result = await explain({ session: sessionKey });
        expect(result.elevated.channel).toBe("telegram");
        expect(result.elevated.allowedByConfig).toBe(true);
        expect(result.elevated.allowFrom.global).toEqual(["123456"]);
      });
    } finally {
      restoreActivePluginRegistrySnapshot(previousRegistry);
    }
  });
  it.each([
    [
      "nope-agent",
      'Unknown agent id "nope-agent". Run openclaw agents list to see configured agents.',
      "Error",
    ],
    [
      "客服",
      "Invalid --agent id. Run openclaw agents list to see configured agents.",
      "ExpectedCliError",
    ],
    [
      "---",
      "Invalid --agent id. Run openclaw agents list to see configured agents.",
      "ExpectedCliError",
    ],
    [" ", "--agent must not be blank", "ExpectedCliError"],
  ])("rejects an explicit agent %j", async (agent, message, name) => {
    mockCfg = config({ mode: "off" }, { main: {} });
    await expect(explain({ agent })).rejects.toMatchObject({ message, name });
  });
  it("reads a missing session without creating or registering an agent database", async () => {
    await withOpenClawTestState({ label: "sandbox-explain-readonly" }, async (state) => {
      const agentDatabasePath = path.join(state.agentDir("readonly"), "openclaw-agent.sqlite");
      mockCfg = config(
        { mode: "off" },
        { readonly: { workspace: state.workspaceDir } },
        { session: { store: agentDatabasePath } },
      );
      const stateDatabase = openOpenClawStateDatabase({ env: state.env });

      await explain({ agent: "readonly" });

      expect(stateDatabase.db.prepare("SELECT agent_id FROM agent_databases").all()).toEqual([]);
      await expect(fs.stat(agentDatabasePath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("reports host Claude Code only while the session selects it", async () => {
    testing.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
    onTestFinished(testing.resetDepsForTest);
    const model = "anthropic/claude-sonnet-4-6";
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const sessionKey = "agent:builder:main";
    mockCfg = config(
      { mode: "all" },
      { builder: { model, models: { [model]: { agentRuntime: { id: "claude-cli" } } } } },
      { session: { store: storePath } },
    );
    const report = await explain({ agent: "builder", json: false });
    expect(report).toContain(
      "Tool sandbox: enabled\n  Claude Code runs on the host, outside the sandbox.",
    );
    expect(report).not.toContain("runtime: sandboxed");

    for (const route of [
      { execHost: "node", execNode: "laptop" },
      { agentRuntimeOverride: "openclaw" },
    ]) {
      await replaceSessionEntry(
        { storePath, sessionKey },
        { sessionId: "chat", updatedAt: 1, ...route },
      );
      expect(await explain({ session: sessionKey, json: false })).not.toContain("Claude Code");
    }
  });

  it("reports the effective rw workspace and podman mount without changing workspaceRoot", async () => {
    mockCfg = config(
      {
        mode: "all",
        backend: "podman",
        scope: "agent",
        workspaceAccess: "rw",
        workspaceRoot: "/tmp/openclaw-sandboxes",
      },
      { builder: { workspace }, research: { workspace: "/tmp/openclaw-research-workspace" } },
      { session: { store: "/tmp/openclaw-test-sessions-{agentId}.json" } },
      { ownership: "explicit" },
    );

    const { agentId, sandbox } = await explain({ agent: "builder" });
    expect(agentId).toBe("builder");
    expect(sandbox).toMatchObject({
      backend: "podman",
      workspaceRoot: "/tmp/openclaw-sandboxes",
      effectiveHostWorkspaceRoot: workspace,
      runtimeWorkdir: "/workspace",
      workspaceSource: "agent",
    });
    expect(sandbox.workspaceMounts).toEqual([
      { hostRoot: workspace, containerRoot: "/workspace", writable: true, source: "workspace" },
    ]);
  });

  it("separates refused binds from mounts and uses effective per-agent flags", async () => {
    const outside = "/srv/shared/reference:/reference:ro";
    const reserved = `${workspace}/data:/workspace/data:ro`;
    mockCfg = config(
      { mode: "all", workspaceAccess: "rw", docker: { binds: [outside] } },
      { builder: { workspace, sandbox: { docker: { binds: [reserved] } } } },
    );
    const { sandbox } = await explain({ agent: "builder" });
    expect(sandbox.refusedBinds).toEqual([
      expect.objectContaining({
        bind: outside,
        message: expect.stringContaining(
          "agents.defaults.sandbox.docker.dangerouslyAllowExternalBindSources",
        ),
      }),
      expect.objectContaining({
        bind: reserved,
        message: expect.stringContaining(
          "agents.entries.builder.sandbox.docker.dangerouslyAllowReservedContainerTargets",
        ),
      }),
    ]);
    expect(sandbox.workspaceMounts.map((mount: { source: string }) => mount.source)).toEqual([
      "workspace",
    ]);

    mockCfg = config(
      { mode: "all", workspaceAccess: "rw", docker: { binds: [outside] } },
      {
        builder: {
          workspace,
          sandbox: { docker: { binds: [reserved], dangerouslyAllowExternalBindSources: true } },
        },
      },
    );
    const { sandbox: overridden } = await explain({ agent: "builder" });
    expect(overridden.refusedBinds).toEqual([expect.objectContaining({ bind: reserved })]);
    expect(overridden.workspaceMounts).toContainEqual(
      expect.objectContaining({ containerRoot: "/reference" }),
    );
  });

  it("lists a bind that would shadow Podman's init as refused instead of mounted", async () => {
    const bind = `${workspace}/runtime:/run:ro`;
    mockCfg = config(
      {
        mode: "all",
        backend: "podman",
        workspaceAccess: "rw",
        docker: { binds: [bind], dangerouslyAllowReservedContainerTargets: true },
      },
      { builder: { workspace } },
    );

    const { sandbox } = await explain({ agent: "builder" });
    expect(sandbox.refusedBinds).toEqual([
      expect.objectContaining({ bind, message: expect.stringContaining("/run/podman-init") }),
    ]);
    expect(sandbox.workspaceMounts).not.toContainEqual(
      expect.objectContaining({ containerRoot: "/run" }),
    );
  });

  it("reports guest-isolated workspaces and the effective writable-access cap", async () => {
    await withOpenClawTestState({ label: "sandbox-explain-guests" }, async (state) => {
      const storePath = path.join(state.sessionsDir("builder"), "sessions.json");
      const sessionKey = "agent:builder:guest";
      await replaceSessionEntry(
        { storePath, sessionKey },
        {
          sessionId: sessionKey,
          updatedAt: Date.now(),
          sandbox: "required",
          createdActor: { type: "human", source: "profile", id: "guest" },
        },
      );
      mockCfg = config(
        {
          mode: "off",
          scope: "shared",
          workspaceAccess: "rw",
          workspaceRoot: state.statePath("sandboxes"),
        },
        { builder: { workspace: state.workspaceDir } },
        { session: { store: storePath } },
      );

      const readonlyMounts = ["workspace", "agent"].map((source) =>
        expect.objectContaining({ source, writable: false }),
      );
      const { sandbox } = await explain({ session: sessionKey });
      expect(sandbox).toMatchObject({
        scope: "agent",
        workspaceAccess: "ro",
        workspaceSource: "sandbox",
        sessionIsSandboxed: true,
      });
      expect(sandbox.effectiveHostWorkspaceRoot).not.toBe(path.resolve(state.workspaceDir));
      expect(sandbox.workspaceMounts).toEqual(expect.arrayContaining(readonlyMounts));
    });
  });

  it("uses persisted spawned-session workspace and cwd overrides", async () => {
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const sessionKey = "agent:builder:subagent:child";
    await replaceSessionEntry(
      { storePath, sessionKey },
      {
        sessionId: "child-session",
        updatedAt: Date.now(),
        spawnedBy: "agent:builder:main",
        spawnedWorkspaceDir: childWorkspace,
        spawnedCwd: childCwd,
      },
    );
    mockCfg = config(
      { mode: "off" },
      { builder: { workspace } },
      { session: { store: storePath } },
    );

    const { sandbox } = await explain({ session: sessionKey });
    expect(sandbox).toMatchObject({
      effectiveHostWorkspaceRoot: path.resolve(childWorkspace),
      runtimeWorkdir: childCwd,
      workspaceSource: "direct",
    });
  });

  it.each([
    ["global", "main", [undefined, "main", "agent:builder:main", "global"]],
    ["per-sender", "global", ["global"]],
  ] as const)(
    "reads the global sandbox override under %s scope",
    async (scope, mainKey, sessions) => {
      await withOpenClawTestState({ label: "sandbox-explain-global" }, async (state) => {
        const store = path.join(state.sessionsDir("builder"), "sessions.json");
        await replaceSessionEntry(
          { storePath: store, sessionKey: "global" },
          { sessionId: "shared", updatedAt: 1, sandboxMode: "off" },
        );
        mockCfg = config({ mode: "all" }, { builder: {} }, { session: { store, scope, mainKey } });
        for (const session of [...sessions, "guest"]) {
          const guest = session === "guest";
          expect(await explain({ session })).toMatchObject({
            sessionKey:
              session === "global" ? "global" : `agent:builder:${guest ? "guest" : "main"}`,
            sandbox: { sessionIsSandboxed: guest },
          });
        }
      });
    },
  );

  it("keeps a fixed store's global override scoped to its owning agent", async () => {
    await withOpenClawTestState({ label: "sandbox-explain-fixed-owner" }, async (state) => {
      const store = state.statePath("shared.sqlite");
      const seed = (agentId: string, sessionKey: string) =>
        replaceSessionEntry(
          { agentId, storePath: store, sessionKey },
          { sessionId: sessionKey, updatedAt: 1, sandboxMode: "off" },
        );
      await seed("alpha", "global");
      const setOwner = (agentId: string) =>
        (mockCfg = {
          agents: {
            ownership: "explicit",
            entries: { alpha: {}, builder: {} },
            defaults: { sessionStore: { agentId }, sandbox: { mode: "all" } },
          },
          session: { scope: "global", store },
        });
      setOwner("alpha");
      const check = (opts: { agent?: string; session?: string }, agentId: string, sand: boolean) =>
        expect(explain(opts)).resolves.toMatchObject({
          agentId,
          sessionKey: `agent:${agentId}:main`,
          mainSessionKey: "global",
          sandbox: { sessionIsSandboxed: sand },
        });
      for (const opts of [{}, { session: "main" }, { session: "agent:alpha:main" }]) {
        await check(opts, "alpha", false);
      }
      for (const opts of [{ agent: "builder" }, { session: "agent:builder:main" }]) {
        await check(opts, "builder", true);
      }
      setOwner("retired");
      await check({ session: "agent:builder:main" }, "builder", true);
      await seed("builder", "agent:builder:main");
      setOwner("alpha");
      await check({ session: "agent:builder:main" }, "builder", false);
    });
  });

  it("uses the sole configured agent for global sessions", async () => {
    mockCfg = config(
      { mode: "non-main" },
      { ops: { workspace: "/tmp/openclaw-ops-workspace" } },
      { session: { scope: "global" } },
    );

    const parsed = await explain({ agent: "ops", session: "global" });
    expect(parsed).toMatchObject({
      agentId: "ops",
      sandbox: {
        sessionIsSandboxed: false,
        effectiveHostWorkspaceRoot: path.resolve("/tmp/openclaw-ops-workspace"),
      },
    });
  });

  it("rejects a fully qualified session from a different agent", async () => {
    mockCfg = config({ mode: "non-main" }, { main: {}, builder: {} });
    const execution = explain({ agent: "builder", session: "agent:main:main" });
    await expect(execution).rejects.toThrow('belongs to "main", not "builder"');
  });
});
