import { listAgentSessions } from "acpx/runtime";
import type { PluginCommandContext } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpRuntimeError, type OpenClawPluginApi } from "../runtime-api.js";
import { createAcpNativeSessionControls } from "./harness.js";
import { createAcpxNativeSessionCommand, type AcpxSessionAgent } from "./native-session-command.js";

vi.mock("acpx/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("acpx/runtime")>()),
  listAgentSessions: vi.fn(),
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
  await state.cleanup();
});

function controlsFor(prefix: string) {
  return {
    installed: vi.fn(() => true),
    list: vi.fn<AcpxSessionAgent["controls"]["list"]>(async () => ({
      sessions: [
        { sessionId: `${prefix}-1`, cwd: "/ws", title: "Fix the parser", updatedAt: "2026-12-14" },
        { sessionId: `${prefix}-2`, cwd: "/ws", title: "Write docs" },
      ],
    })),
    fork: vi.fn(async () => ({ sessionId: `${prefix}-1-fork` })),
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
  it("lists the bound agent's sessions with resume hints", async () => {
    const { controls, run } = await setup();
    const lastPage = await controls.list(chat, {
      signal: AbortSignal.timeout(1000),
      timeoutMs: 1000,
    });
    const nativeControls = createAcpNativeSessionControls({
      agent: "antigravity",
      label: "Google Antigravity",
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { antigravity: { command: process.execPath } } },
        runtime: createPluginRuntimeMock(),
      }),
      getRuntime: async () => {
        throw new Error("Unexpected runtime operation");
      },
    });
    controls.list.mockImplementation((...args) => nativeControls.list(...args));
    let deadline: AbortSignal | undefined;
    const cursors = [undefined, "older", "oldest"].values();
    vi.mocked(listAgentSessions).mockImplementation(async ({ cursor, signal, cwd, timeoutMs }) => {
      expect(timeoutMs).toBe(185_000);
      expect(cwd).toBe(chat.cwd);
      expect(cursor).toBe(cursors.next().value);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal).toBe(controls.list.mock.lastCall?.[1].signal);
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

  it("keeps found matches and reports when a continuation fails", async () => {
    const { controls, run } = await setup();
    const page = await controls.list(chat, { signal: AbortSignal.timeout(1000), timeoutMs: 1000 });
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
    expect(controls.bind).toHaveBeenCalledWith(chat, "s-1");
    expect(text).toBe(
      "Attached this OpenClaw session to Google Antigravity session s-1. Messages continue it while this chat uses Google Antigravity. Restricted turns still use a private session store.",
    );
  });

  it.each([
    { mapMs: undefined, savedSeconds: undefined, expectedMs: 120_000 },
    { mapMs: 2_500, savedSeconds: undefined, expectedMs: 2_500 },
    { mapMs: 185_000, savedSeconds: undefined, expectedMs: 185_000 },
    { mapMs: 2_500, savedSeconds: 7, expectedMs: 7_000 },
  ])(
    "forks with a $expectedMs ms budget and binds the fork",
    async ({ mapMs, savedSeconds, expectedMs }) => {
      const config =
        mapMs === undefined ? {} : { timeouts: { "plugin.acpx.runtime-operation": mapMs } };
      const { controls, run } = await setup(undefined, config, { timeoutSeconds: savedSeconds });
      const text = await run("resume s-1 --fork");
      expect(controls.fork).toHaveBeenCalledWith(chat, "s-1", {
        signal: expect.any(AbortSignal),
        timeoutMs: expectedMs,
      });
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
