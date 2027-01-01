import fs from "node:fs/promises";
import { forkAgentSession, listAgentSessions } from "acpx/runtime";
import { readConfigFileSnapshotForWrite } from "openclaw/plugin-sdk/config-mutation";
import type { PluginCommandContext } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../index.js";
import { AcpRuntimeError, type OpenClawPluginApi } from "../runtime-api.js";
import { createAcpNativeSessionControls } from "./harness.js";
import { createAcpxNativeSessionCommand, type AcpxSessionAgent } from "./native-session-command.js";

vi.mock("acpx/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("acpx/runtime")>()),
  listAgentSessions: vi.fn(),
  forkAgentSession: vi.fn(),
}));

const activeRun = vi.hoisted(() => ({ sessionId: undefined as string | undefined }));
vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>()),
  resolveActiveEmbeddedRunSessionId: vi.fn(() => activeRun.sessionId),
}));

const agentId = "main";
const sessionId = "chat-1";
const sessionKey = `agent:${agentId}:${sessionId}`;
const chat = { agentId, sessionId, sessionKey, workspaceDir: "/ws", cwd: "/ws" };
let state: OpenClawTestState;

beforeEach(async () => {
  activeRun.sessionId = undefined;
  state = await createOpenClawTestState({ prefix: "acpx-sessions-", applyEnv: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await state.cleanup();
});

function nativeControls(pluginConfig?: OpenClawPluginApi["pluginConfig"]) {
  return createAcpNativeSessionControls({
    agent: "antigravity",
    label: "Google Antigravity",
    api: createTestPluginApi({
      id: "acpx",
      pluginConfig: { ...pluginConfig, agents: { antigravity: { command: process.execPath } } },
      runtime: createPluginRuntimeMock(),
    }),
    getRuntime: async () => {
      throw new Error("Unexpected runtime operation");
    },
  });
}

function sessionPage(prefix: string) {
  return {
    sessions: [
      { sessionId: `${prefix}-1`, cwd: "/ws", title: "Fix the parser", updatedAt: "2026-12-14" },
      { sessionId: `${prefix}-2`, cwd: "/ws", title: "Write docs" },
    ],
  };
}

function controlsFor(prefix: string) {
  return {
    installed: vi.fn(() => true),
    binding: vi.fn<AcpxSessionAgent["controls"]["binding"]>(),
    refresh: vi.fn<AcpxSessionAgent["controls"]["refresh"]>(),
    list: vi.fn<AcpxSessionAgent["controls"]["list"]>(async () => sessionPage(prefix)),
    fork: vi.fn<AcpxSessionAgent["controls"]["fork"]>(async () => ({
      sessionId: `${prefix}-1-fork`,
    })),
    bind: vi.fn(async () => {}),
  };
}

async function setup(
  entryFields: Record<string, unknown> = { agentHarnessId: "acp-antigravity" },
  config: Record<string, unknown> = {},
  pluginConfig?: OpenClawPluginApi["pluginConfig"],
) {
  await upsertSessionEntry({
    agentId,
    sessionKey,
    storePath: resolveStorePath(undefined, { agentId }),
    entry: { sessionId, updatedAt: 1, ...entryFields },
  });
  const controls = controlsFor("s");
  const piControls = controlsFor("pi");
  const enabled = { value: true };
  const api = {
    pluginConfig,
    runtime: { agent: { resolveAgentWorkspaceDir: () => "/ws" } },
  } as unknown as OpenClawPluginApi;
  const command = createAcpxNativeSessionCommand({
    api,
    agents: new Map([
      [
        "acp-antigravity",
        {
          label: "Google Antigravity",
          controls,
          containedTurns: true,
          isEnabled: () => enabled.value,
        },
      ],
      [
        "acp-pi",
        { label: "Pi", controls: piControls, containedTurns: false, isEnabled: () => true },
      ],
    ]),
  });
  const run = async (args: string, overrides: Partial<PluginCommandContext> = {}) =>
    (
      await command.handler({
        channel: "webchat",
        isAuthorizedSender: true,
        senderIsOwner: true,
        agentId,
        sessionKey,
        sessionId,
        args,
        commandBody: `/acpx ${args}`,
        config,
        ...overrides,
      } as PluginCommandContext)
    ).text;
  return { command, controls, piControls, enabled, run };
}

describe("/acpx agent sessions", () => {
  it("reserves a refresh only inside the admitted owner session operation", async () => {
    const { piControls, run } = await setup({ agentHarnessId: "acp-pi" });
    const assertCurrent = vi.fn();
    const runtimeContext: PluginCommandContext["runtimeContext"] = {
      withIdleSession: async (action) => action(assertCurrent),
    };
    expect(
      await run("refresh initial request-1", { senderIsOwner: false, runtimeContext }),
    ).toContain("requires an authorized chat owner");
    expect(piControls.refresh).not.toHaveBeenCalled();
    piControls.refresh.mockResolvedValue({
      revision: "initial",
      pending: {
        expectedRevision: "initial",
        operationId: "request-1",
        candidateRevision: "candidate",
      },
    });
    expect(
      await run("refresh initial request-1", {
        assertOwnerCurrent: assertCurrent,
        runtimeContext,
      }),
    ).toContain("Refresh request-1 is queued");
    expect(piControls.refresh).toHaveBeenCalledWith(chat, "initial", "request-1", assertCurrent);
    const committed = {
      expectedRevision: "initial",
      operationId: "request-1",
      candidateRevision: "candidate",
    };
    const pending = {
      expectedRevision: "candidate",
      operationId: "request-2",
      candidateRevision: "candidate-two",
    };
    piControls.refresh.mockResolvedValue({ revision: "candidate", pending, committed });
    piControls.binding.mockResolvedValue({ revision: "candidate", pending, committed });
    const owner = { assertOwnerCurrent: assertCurrent, runtimeContext };
    for (const args of ["refresh initial request-1", "binding"]) {
      const status = await run(args, owner);
      expect(status).toContain("Refresh request-1 committed.");
      expect(status).toContain("Refresh request-2 is queued");
    }
  });

  it("lists the bound agent's sessions with resume hints", async () => {
    const { controls, run } = await setup();
    const lastPage = sessionPage("s");
    const native = nativeControls();
    controls.list.mockImplementation((...args) => native.list(...args));
    let deadline: AbortSignal | undefined;
    const cursors = [undefined, "older", "oldest"].values();
    vi.mocked(listAgentSessions).mockImplementation(async ({ cursor, signal, cwd, timeoutMs }) => {
      expect(timeoutMs).toBe(185_000);
      expect(cwd).toBe(chat.cwd);
      expect(cursor).toBe(cursors.next().value);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal).toBe(controls.list.mock.lastCall?.[1].commandSignal);
      deadline ??= signal;
      expect(signal).toBe(deadline);
      if (cursor === "older") {
        return { sessions: [], nextCursor: "oldest" };
      }
      if (cursor === "oldest") {
        return lastPage;
      }
      return {
        sessions: [{ sessionId: "new", cwd: "/ws", title: "Other work" }],
        nextCursor: "older",
      };
    });
    const text = await run("threads PaRsEr", {
      config: { timeouts: { "plugin.acpx.runtime-operation": 185_000 } },
    });
    expect(text).toContain("Google Antigravity sessions:");
    expect(text).toContain("- s-1 - Fix the parser (/ws, 2026-12-14)\n  Resume: /acpx resume s-1");
    expect(text).not.toContain("s-2");
    expect(text).toContain("Restricted turns run Google Antigravity in a private session store");
  });

  it.each([
    { name: "defaults", commandMs: 120_000, requestMs: 120_000 },
    {
      name: "saved request on reload",
      saved: 7,
      reload: true,
      commandMs: 120_000,
      requestMs: 7_000,
    },
    {
      name: "saved request before the map",
      saved: 7,
      request: 2_500,
      commandMs: 120_000,
      requestMs: 7_000,
    },
    {
      name: "shorter command with partial matches",
      command: 6_000,
      commandMs: 6_000,
      requestMs: 120_000,
      partial: true,
    },
    {
      name: "longer command",
      command: 180_000,
      pageMs: 65_000,
      commandMs: 180_000,
      requestMs: 120_000,
    },
    {
      name: "shorter request",
      request: 2_500,
      commandMs: 120_000,
      requestMs: 2_500,
      failure: "Page timed out",
    },
    {
      name: "longer request",
      request: 185_000,
      pageMs: 65_000,
      commandMs: 120_000,
      requestMs: 185_000,
      failure: "Command timed out",
    },
  ])(
    "searches native pages with $name",
    async ({
      command,
      request,
      saved,
      reload,
      pageMs = 4_000,
      commandMs,
      requestMs,
      failure,
      partial,
    }) => {
      const config = {
        plugins: {
          entries: {
            acpx: {
              config: {
                agents: { antigravity: { command: process.execPath } },
                ...(saved === undefined ? {} : { timeoutSeconds: saved }),
              },
            },
          },
        },
        ...(command === undefined && request === undefined
          ? {}
          : {
              timeouts: {
                ...(command === undefined ? {} : { "plugin.acpx.native-session-command": command }),
                ...(request === undefined ? {} : { "plugin.acpx.runtime-operation": request }),
              },
            }),
      };
      await state.writeConfig(config);
      const original = await fs.readFile(state.configPath);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new Error("Command timed out")), ms);
        return controller.signal;
      });
      for (let i = 0; i < (reload ? 2 : 1); i++) {
        const { snapshot } = await readConfigFileSnapshotForWrite({ observe: false });
        expect(snapshot.valid).toBe(true);
        const registerCommand = vi.fn<OpenClawPluginApi["registerCommand"]>();
        plugin.register(
          createTestPluginApi({
            id: "acpx",
            config: snapshot.config,
            pluginConfig: snapshot.config.plugins?.entries?.acpx?.config,
            runtime: createPluginRuntimeMock({
              config: { current: () => snapshot.config },
              agent: { resolveAgentWorkspaceDir: () => chat.workspaceDir },
            }),
            registerCommand,
          }),
        );
        const registered = registerCommand.mock.calls.find(([value]) => value.name === "acpx")?.[0];
        if (!registered) {
          throw new Error("Missing /acpx command");
        }
        const list = vi
          .mocked(listAgentSessions)
          .mockClear()
          .mockImplementation(async ({ cursor, signal, timeoutMs }) => {
            vi.advanceTimersByTime(pageMs);
            signal?.throwIfAborted();
            if (timeoutMs !== undefined && pageMs > timeoutMs) {
              throw new Error("Page timed out");
            }
            return cursor === "older"
              ? {
                  sessions: [{ sessionId: "s-1", cwd: "/ws", title: "Fix the parser" }],
                }
              : {
                  sessions: [
                    {
                      sessionId: "new",
                      cwd: "/ws",
                      title: partial ? "Parser notes" : "Other work",
                    },
                  ],
                  nextCursor: "older",
                };
          });
        timeout.mockClear();
        const args = "threads PaRsEr --agent antigravity";
        const { text } = await registered.handler({
          channel: "webchat",
          isAuthorizedSender: true,
          senderIsOwner: true,
          agentId,
          sessionKey,
          sessionId,
          args,
          commandBody: `/acpx ${args}`,
          config: snapshot.config,
          requestConversationBinding: vi.fn(),
          detachConversationBinding: vi.fn(),
          getCurrentConversationBinding: vi.fn(),
        });
        if (partial) {
          expect(text).toContain("Resume: /acpx resume new --agent antigravity");
          expect(text).toContain("The search did not finish. More sessions may match; try again.");
          expect(text).not.toContain("resume s-1");
        } else if (failure) {
          expect(text).toContain(`/acpx threads failed: ${failure}`);
          expect(text).not.toContain("Resume:");
        } else {
          expect(text).toContain("Resume: /acpx resume s-1 --agent antigravity");
          expect(text).not.toContain("Other work");
        }
        expect(list.mock.calls.map(([options]) => options.cursor)).toEqual(
          failure === "Page timed out" ? [undefined] : [undefined, "older"],
        );
        const signal = list.mock.calls[0]?.[0].signal;
        expect(signal).toBeInstanceOf(AbortSignal);
        for (const [options] of list.mock.calls) {
          expect(options.cwd).toBe(chat.cwd);
          expect(options.timeoutMs).toBe(requestMs);
          expect(options.signal).toBe(signal);
        }
        expect(timeout.mock.calls).toEqual([[commandMs]]);
        expect(signal).toBe(timeout.mock.results[0]?.value);
        expect(await fs.readFile(state.configPath)).toEqual(original);
      }
    },
  );

  it("keeps found matches and reports when a continuation fails", async () => {
    const { controls, run } = await setup();
    const page = sessionPage("s");
    controls.list
      .mockResolvedValueOnce({ ...page, nextCursor: "older" })
      .mockRejectedValueOnce(new Error("Agent unavailable"));
    const partial = await run("threads parser");
    expect(partial).toContain("Resume: /acpx resume s-1");
    expect(partial).toContain("The search did not finish. More sessions may match; try again.");
    controls.list
      .mockResolvedValueOnce({ sessions: [], nextCursor: "older" })
      .mockRejectedValueOnce(new Error("Agent unavailable"));
    const failed = await run("threads parser");
    expect(failed).toContain("/acpx threads failed: Agent unavailable");
    expect(failed).not.toContain("No Google Antigravity sessions");
  });

  it("uses --agent when the chat has no ACP binding and refuses without one", async () => {
    const { piControls, run } = await setup({});
    expect(await run("threads")).toBe(
      "This chat has no ACP agent session yet. Add --agent <id> with one of: antigravity, pi.",
    );
    piControls.installed.mockReturnValueOnce(false);
    expect(await run("threads")).toContain("with one of: antigravity.");
    piControls.list.mockResolvedValueOnce({
      sessions: Array.from({ length: 12 }, (_, i) => ({ sessionId: `pi-${i + 1}`, cwd: "/ws" })),
      nextCursor: "older",
    });
    const text = await run("threads --agent pi");
    expect(piControls.list).toHaveBeenCalledOnce();
    expect(text?.match(/Resume:/g)).toHaveLength(10);
    expect(text).not.toContain("pi-11");
    expect(text).toContain("Resume: /acpx resume pi-1 --agent pi");
    expect(await run("threads --agent nope")).toContain("Unknown ACP agent nope.");
  });

  it("binds the chat to the selected session immediately", async () => {
    const { controls, run } = await setup();
    const text = await run("resume s-1");
    expect(controls.fork).not.toHaveBeenCalled();
    expect(controls.bind).toHaveBeenCalledWith(chat, "s-1");
    expect(text).toBe(
      "Attached this OpenClaw session to Google Antigravity session s-1. Messages continue it while this chat uses Google Antigravity. Restricted turns still use a private session store.",
    );
  });

  it.each([
    { mapMs: undefined, commandMs: undefined, savedSeconds: undefined, expectedMs: 120_000 },
    { mapMs: 2_500, commandMs: 180_000, savedSeconds: undefined, expectedMs: 2_500 },
    { mapMs: 185_000, commandMs: 3_000, savedSeconds: undefined, expectedMs: 185_000 },
    { mapMs: 2_500, commandMs: undefined, savedSeconds: 7, expectedMs: 7_000 },
  ])(
    "forks with a $expectedMs ms budget and binds the fork",
    async ({ mapMs, commandMs, savedSeconds, expectedMs }) => {
      const config = {
        timeouts: {
          ...(mapMs === undefined ? {} : { "plugin.acpx.runtime-operation": mapMs }),
          ...(commandMs === undefined ? {} : { "plugin.acpx.native-session-command": commandMs }),
        },
      };
      const pluginConfig = { timeoutSeconds: savedSeconds };
      const { controls, run } = await setup(undefined, config, pluginConfig);
      const native = nativeControls(pluginConfig);
      controls.fork.mockImplementation((...args) => native.fork(...args));
      vi.mocked(forkAgentSession).mockResolvedValueOnce({ sessionId: "s-1-fork" });
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const assertCurrent = vi.fn();
      const text = await run("resume s-1 --fork", {
        runtimeContext: { withIdleSession: async (action) => action(assertCurrent) },
      });
      expect(controls.binding).toHaveBeenCalledBefore(controls.fork);
      expect(assertCurrent).toHaveBeenCalledBefore(controls.fork);
      expect(timeout.mock.calls).toEqual([[commandMs ?? 120_000]]);
      expect(forkAgentSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: "s-1",
          signal: timeout.mock.results[0]?.value,
          timeoutMs: expectedMs,
        }),
      );
      expect(controls.bind).toHaveBeenCalledWith(chat, "s-1-fork");
      expect(text).toContain("Forked Google Antigravity session s-1 into s-1-fork");
    },
  );

  it("binds an unbound chat through --agent", async () => {
    const { piControls, run } = await setup({});
    const text = await run("resume pi-1 --agent pi");
    expect(piControls.bind).toHaveBeenCalledWith(chat, "pi-1");
    expect(text).toContain("Messages continue it while this chat uses Pi.");
  });

  it("uses the chat agent's configured cwd and rejects a bare --agent", async () => {
    const { piControls, controls, run } = await setup(
      {},
      { agents: { entries: { main: { cwd: "/repo" } } } },
    );
    await run("resume pi-1 --agent pi");
    expect(piControls.bind).toHaveBeenCalledWith({ ...chat, cwd: "/repo" }, "pi-1");
    expect(await run("resume s-1 --agent")).toContain("Unknown ACP agent &lt;unknown&gt;.");
    expect(controls.bind).not.toHaveBeenCalled();
  });

  it("refuses visibly while a turn is running", async () => {
    const { controls, run } = await setup();
    activeRun.sessionId = sessionId;
    expect(await run("resume s-1")).toBe(
      "A turn is running in this chat. Run /acpx resume again when it finishes.",
    );
    expect(controls.bind).not.toHaveBeenCalled();
  });

  it("refuses a disabled agent and reports unsupported controls", async () => {
    const { controls, enabled, run } = await setup();
    controls.list.mockRejectedValueOnce(
      new AcpRuntimeError("ACP_BACKEND_UNSUPPORTED_CONTROL", "no list"),
    );
    expect(await run("threads")).toBe("This agent does not support listing its sessions.");
    controls.fork.mockRejectedValueOnce(
      new AcpRuntimeError("ACP_BACKEND_UNSUPPORTED_CONTROL", "no fork"),
    );
    expect(await run("resume s-1 --fork")).toBe(
      "This agent does not support forking its sessions.",
    );
    expect(controls.bind).not.toHaveBeenCalled();
    enabled.value = false;
    expect(await run("threads")).toContain("Google Antigravity is disabled.");
  });

  it("keeps the fork id when attaching the fork fails", async () => {
    const { controls, run } = await setup();
    controls.bind.mockRejectedValueOnce(new Error("Resource not found"));
    expect(await run("resume s-1 --fork")).toBe(
      "Forked into s-1-fork, but attaching it failed: Resource not found. Run /acpx resume s-1-fork to attach the fork.",
    );
  });

  it("refuses a pending refresh before requesting a native fork", async () => {
    const { piControls, run } = await setup({ agentHarnessId: "acp-pi" });
    const assertCurrent = vi.fn();
    piControls.binding.mockResolvedValue({
      revision: "initial",
      pending: {
        expectedRevision: "initial",
        operationId: "refresh-1",
        candidateRevision: "candidate-1",
      },
    });
    expect(
      await run("resume pi-1 --fork", {
        assertOwnerCurrent: assertCurrent,
        runtimeContext: { withIdleSession: async (action) => action(assertCurrent) },
      }),
    ).toContain("A native session refresh is pending.");
    expect(piControls.fork).not.toHaveBeenCalled();
    expect(piControls.bind).not.toHaveBeenCalled();
  });

  it("keeps --agent in the fork recovery hint and names an unsupported resume", async () => {
    const { controls, piControls, run } = await setup({});
    piControls.bind.mockRejectedValueOnce(new Error("Resource not found"));
    expect(await run("resume pi-1 --agent pi --fork")).toContain(
      "Run /acpx resume pi-1-fork --agent pi to attach the fork.",
    );
    piControls.bind.mockRejectedValueOnce(
      new AcpRuntimeError("ACP_BACKEND_UNSUPPORTED_CONTROL", "no resume"),
    );
    expect(await run("resume pi-1 --agent pi")).toBe(
      "This agent does not support resuming its sessions.",
    );
    expect(controls.bind).not.toHaveBeenCalled();
  });

  it("reports bind failures visibly", async () => {
    const { controls, run } = await setup();
    controls.bind.mockRejectedValueOnce(new Error("Resource not found"));
    expect(await run("resume s-9")).toBe(
      "/acpx resume failed: Resource not found\nCheck the session id with /acpx threads and that the agent is installed and signed in, then run the command again.",
    );
  });

  it("requires operator admin and prints usage for bad input", async () => {
    const { command, run } = await setup();
    expect(command.requiredScopes).toEqual(["operator.admin"]);
    expect(await run("resume")).toContain("Usage: /acpx resume <session-id>");
    expect(await run("bogus")).toContain("Usage: /acpx threads");
  });
});
