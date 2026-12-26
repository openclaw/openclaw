// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import { i18n } from "../../i18n/index.ts";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { beginChatMetadataPublication } from "../../lib/chat/chat-metadata-store.ts";
import {
  SLASH_COMMANDS,
  getSlashCommandCategoryLabel,
  getSlashCommandDescription,
} from "../../lib/chat/commands.ts";
import {
  applyRemoteSlashCommandsResult,
  invalidateSessionSlashCommands,
  refreshSlashCommands,
} from "../../lib/chat/slash-command-catalog.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
import { dispatchChatSlashCommand } from "./chat-commands.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { beginChatSending } from "./chat-send-state.ts";

it("keeps a newer send busy when a delayed redirect is acknowledged", async () => {
  const ack = createDeferred<{ status: string; runId: string }>();
  const host = makeChatHost({
    requestHandlers: { "chat.send": () => ack.promise },
    renderLifecycle: {
      afterCommit: (_effect, onCancel) => {
        onCancel?.();
        return () => undefined;
      },
    },
  });
  const redirect = dispatchChatSlashCommand(host, "redirect", "Change direction");
  onTestFinished(async () => {
    ack.resolve({ status: "started", runId: "redirect-run" });
    await redirect;
  });
  await vi.waitFor(() =>
    expect(host.request).toHaveBeenCalledWith(
      "chat.send",
      expect.objectContaining({ queueMode: "interrupt" }),
      expect.anything(),
    ),
  );
  const sendingSessionKey = host.sessionKey;
  const finishSending = beginChatSending(
    host,
    () => visibleSessionMatches(host, sendingSessionKey, undefined),
    { sessionKey: sendingSessionKey },
  );
  onTestFinished(finishSending);
  ack.resolve({ status: "started", runId: "redirect-run" });
  expect(await redirect).toBe("completed");
  expect(host.chatSending).toBe(true);
  finishSending();
  expect(host.chatSending).toBe(false);
});

const commandByName = (name: string) => SLASH_COMMANDS.find((entry) => entry.name === name);
const commandResult = (name: string) => ({ commands: [remoteCommand(name, name)] });

function catalogFixture() {
  const client = new GatewayBrowserClient({ url: "ws://127.0.0.1:12345" });
  vi.spyOn(client, "hello", "get").mockReturnValue(gatewayHelloForMethods(["commands.list"]));
  const request = vi.spyOn(client, "request");
  onTestFinished(async () => {
    request.mockRestore();
    vi.useRealTimers();
    await refreshSlashCommands({ client: null });
  });
  const refresh = (sessionKey?: string) =>
    refreshSlashCommands({ client, agentId: "main", sessionKey });
  return { client, request, refresh };
}

function resetHost(confirm: () => Promise<boolean>) {
  const host = makeChatHost({
    requestHandlers: {},
    sessionKey: "agent:main:current",
    confirmConversationReset: vi.fn(confirm),
  });
  vi.spyOn(host.sessions, "reset");
  return host;
}

function remoteCommand(name: string, description: string) {
  return {
    name,
    textAliases: [`/${name}`],
    description,
    source: "plugin" as const,
    scope: "text" as const,
    acceptsArgs: false,
  };
}

describe("refreshSlashCommands", () => {
  it("does not reuse commands from a previous connection when the first demand fails", async () => {
    const { client, request, refresh } = catalogFixture();
    request
      .mockResolvedValueOnce(commandResult("previous_viewer"))
      .mockRejectedValueOnce(new Error("unavailable"));
    await refresh("agent:main:shared");
    expect(commandByName("previous_viewer")).toBeDefined();
    vi.spyOn(client, "hello", "get").mockReturnValue(gatewayHelloForMethods(["commands.list"]));
    await refresh("agent:main:shared");
    expect(request).toHaveBeenCalledTimes(2);
    expect(commandByName("previous_viewer")).toBeUndefined();
    expect(commandByName("new")).toBeDefined();
  });
  it("keeps managed command catalogs scoped to the session when the same viewer switches chats", async () => {
    const { request, refresh } = catalogFixture();
    request.mockResolvedValueOnce(commandResult("notes_alex"));
    request.mockResolvedValueOnce(commandResult("notes_sam"));
    await refresh("agent:main:alex");
    expect(commandByName("notes_alex")).toBeDefined();
    await refresh("agent:main:sam");
    expect(commandByName("notes_sam")).toBeDefined();
    expect(commandByName("notes_alex")).toBeUndefined();
    expect(request).toHaveBeenLastCalledWith("commands.list", {
      agentId: "main",
      sessionKey: "agent:main:sam",
      includeArgs: true,
      scope: "text",
    });
    await refresh("agent:main:alex");
    expect(request).toHaveBeenCalledTimes(2);
    expect(commandByName("notes_alex")).toBeDefined();
  });
  it("retires in-flight commands after an explicit selection invalidation", async () => {
    const { client, request, refresh } = catalogFixture();
    const scope = { agentId: "main", sessionKey: "agent:main:shared" };
    const { promise: pending, resolve: settle } =
      createDeferred<ReturnType<typeof commandResult>>();
    request.mockImplementationOnce(async () => pending).mockResolvedValue(commandResult("new_pin"));
    const stale = refresh(scope.sessionKey);
    invalidateSessionSlashCommands(client, scope);
    await refresh(scope.sessionKey);
    settle(commandResult("old_pin"));
    await stale;
    await refresh(scope.sessionKey);
    expect(request).toHaveBeenCalledTimes(2);
    expect(commandByName("new_pin")).toBeDefined();
    expect(commandByName("old_pin")).toBeUndefined();
  });

  it("keeps New session catalogs separate per selected project", async () => {
    const { client, request } = catalogFixture();
    request
      .mockResolvedValueOnce(commandResult("alpha_skill"))
      .mockResolvedValueOnce(commandResult("beta_skill"));
    beginChatMetadataPublication(client, { agentId: "main" }).publish(commandResult("agent_only"));
    const refreshProject = (projectId?: string) =>
      refreshSlashCommands({ client, agentId: "main", projectId });
    await refreshProject("project-alpha");
    expect(commandByName("alpha_skill")).toBeDefined();
    await refreshProject("project-beta");
    expect(commandByName("beta_skill")).toBeDefined();
    expect(commandByName("alpha_skill")).toBeUndefined();
    await refreshProject();
    expect(commandByName("agent_only")).toBeDefined();
    expect(commandByName("beta_skill")).toBeUndefined();
    await refreshProject("project-alpha");
    expect(commandByName("alpha_skill")).toBeDefined();
    const projectRequest = (projectId: string) => [
      "commands.list",
      { agentId: "main", projectId, includeArgs: true, scope: "text" },
    ];
    expect(request.mock.calls).toEqual([
      projectRequest("project-alpha"),
      projectRequest("project-beta"),
    ]);
  });

  it("reads a project session's own catalog instead of agent-scoped metadata", async () => {
    const { client, request } = catalogFixture();
    request
      .mockResolvedValueOnce(commandResult("alpha_session_skill"))
      .mockResolvedValueOnce(commandResult("rebound_session_skill"));
    const sessionKey = "agent:main:project-session";
    beginChatMetadataPublication(client, { agentId: "main", sessionKey }).publish(
      commandResult("agent_only"),
    );
    const projectId = "project-alpha";
    await refreshSlashCommands({ client, agentId: "main", sessionKey, projectId });
    expect(commandByName("agent_only")).toBeDefined();
    expect(request).not.toHaveBeenCalled();
    const refreshScoped = (sessionSkillScope: string) =>
      refreshSlashCommands({ client, agentId: "main", sessionKey, projectId, sessionSkillScope });
    await refreshScoped('[null,"/alpha"]');
    expect(commandByName("alpha_session_skill")).toBeDefined();
    expect(commandByName("agent_only")).toBeUndefined();
    expect(request).toHaveBeenLastCalledWith("commands.list", {
      agentId: "main",
      sessionKey,
      includeArgs: true,
      scope: "text",
    });
    await refreshScoped('["wt",null]');
    expect(commandByName("rebound_session_skill")).toBeDefined();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("resolves localized UI command metadata", () => {
    expect(getSlashCommandDescription(commandByName("clear")!)).toBe("Clear this conversation");
    expect(getSlashCommandCategoryLabel("tools")).toBe("Tools");
  });

  it("requests the gateway default agent when no explicit agentId is available", async () => {
    const { client, request } = catalogFixture();
    request.mockResolvedValue(commandResult("pair"));
    await refreshSlashCommands({ client });
    expect(request).toHaveBeenCalledWith("commands.list", {
      includeArgs: true,
      scope: "text",
    });
    expect(commandByName("pair")).toMatchObject({
      description: "pair",
      executeLocal: false,
      tier: "standard",
    });
  });

  it("keeps local fallback commands after repeated gateway failures", async () => {
    const { request, refresh } = catalogFixture();
    request.mockRejectedValue(new Error("offline"));
    await refresh();
    await refresh();
    expect(request).toHaveBeenCalledTimes(2);
    expect(commandByName("help")).toMatchObject({ key: "help", executeLocal: true });
  });

  it.each(["failed", "denied"])(
    "does not publish a %s fallback as a session catalog",
    async (mode) => {
      const { client, request } = catalogFixture();
      if (mode === "denied") {
        vi.spyOn(client, "hello", "get").mockReturnValue(
          gatewayHelloForMethods(["commands.list"], []),
        );
      } else {
        request.mockRejectedValue(new Error("offline"));
      }
      const onResolved = vi.fn();
      await refreshSlashCommands({
        client,
        agentId: "main",
        sessionKey: "agent:main:shared",
        onResolved,
      });
      expect(commandByName("help")).toMatchObject({ key: "help", executeLocal: true });
      expect(onResolved).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(mode === "denied" ? 0 : 1);
    },
  );

  it("retains a cached session catalog when a later refresh fails", async () => {
    vi.useFakeTimers();
    const { client, request } = catalogFixture();
    request.mockResolvedValueOnce(commandResult("saved_skill"));
    request.mockRejectedValueOnce(new Error("offline"));
    const onResolved = vi.fn();
    const refresh = () =>
      refreshSlashCommands({
        client,
        agentId: "main",
        sessionKey: "agent:main:shared",
        onResolved,
      });
    await refresh();
    vi.advanceTimersByTime(60_001);
    await refresh();
    expect(request).toHaveBeenCalledTimes(2);
    expect(onResolved).toHaveBeenCalledTimes(2);
    expect(onResolved).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: "saved_skill" })]),
    );
    expect(commandByName("saved_skill")).toBeDefined();
  });

  it("coalesces duplicate refreshes for the same agent", async () => {
    const { promise: first, resolve: resolveFirst } = createDeferred<unknown>();
    const { request, refresh } = catalogFixture();
    request.mockImplementationOnce(async () => await first);
    const pending = refresh();
    const duplicate = refresh();
    resolveFirst(commandResult("pair"));
    await Promise.all([pending, duplicate]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(commandByName("pair")).toBeDefined();
  });

  it.each(["expired", "invalidated"])("uses the metadata owner with a %s catalog", async (mode) => {
    vi.useFakeTimers();
    const { client, request, refresh } = catalogFixture();
    request.mockResolvedValue(commandResult("requested-command"));
    if (mode === "expired") {
      await refresh();
      vi.advanceTimersByTime(60_001);
    }
    const metadata = commandResult("metadata-command");
    beginChatMetadataPublication(client, { agentId: "main" }).publish(metadata);
    if (mode === "invalidated") {
      applyRemoteSlashCommandsResult(metadata);
      invalidateChatMetadataStore(client);
    }
    await refresh();
    expect(request).toHaveBeenCalledOnce();
    expect(
      commandByName(mode === "expired" ? "metadata-command" : "requested-command"),
    ).toBeDefined();
  });
});

describe("local command dispatch", () => {
  const commandHost = () =>
    makeChatHost({
      requestHandlers: {},
      renderLifecycle: { afterCommit: () => () => undefined },
    });

  it("keeps an unexpected command diagnostic separate from the transcript fallback", async () => {
    const host = commandHost();
    const executor = await import("./chat-command-executor.ts");
    const execute = vi
      .spyOn(executor, "executeSlashCommand")
      .mockRejectedValueOnce(new Error("Example command exception"));
    onTestFinished(() => {
      execute.mockRestore();
    });

    await expect(dispatchChatSlashCommand(host, "help", "")).resolves.toBe("failed");
    expect(host.chatMessages).toMatchObject([
      { role: "system", content: "OpenClaw couldn’t finish `/help`." },
    ]);
    expect(host.chatError).toBe("Example command exception");
  });

  it("explains the /fast options without making a request for an invalid mode", async () => {
    const host = commandHost();

    await expect(dispatchChatSlashCommand(host, "fast", "turbo")).resolves.toBe("completed");
    expect(host.chatMessages).toMatchObject([
      {
        role: "system",
        content:
          "“turbo” isn’t a fast mode option. Use on, off, auto, or default to change it, or status to check it.",
      },
    ]);
    expect(host.request).not.toHaveBeenCalled();
  });

  it("does not run a command after its Gateway changes while loading", async () => {
    const host = makeChatHost({ requestHandlers: {} });
    const pending = dispatchChatSlashCommand(host, "model", "example/model");
    host.connectionEpoch += 1;
    await expect(pending).resolves.toBe("cancelled");
    expect(host.request).not.toHaveBeenCalled();
    expect(host.chatMessages).toEqual([]);
  });
});

describe("conversation reset confirmation", () => {
  it.each(["owner", "viewer"] as const)(
    "authorizes /stop with narrow scope for a %s session",
    async (sharingRole) => {
      const sessionKey = "agent:main:current";
      const host = makeChatHost({
        sessionKey,
        chatRunId: "run-1",
        hello: sessionMutationGatewayHello(["operator.sessions.write"]),
        sessionsResult: {
          ...createSessionsListResult(),
          sessions: [{ key: sessionKey, kind: "direct", sessionId: "session-1", sharingRole }],
        },
        requestHandlers: { "sessions.abort": { status: "aborted" } },
      });
      const result = await dispatchChatSlashCommand(host, "stop", "");
      expect(result).toBe(sharingRole === "owner" ? "completed" : "failed");
      expect(host.request).toHaveBeenCalledTimes(sharingRole === "owner" ? 1 : 0);
      if (sharingRole === "owner") {
        expect(host.request).toHaveBeenCalledWith("sessions.abort", {
          userInitiated: true,
          key: sessionKey,
        });
      }
    },
  );

  it.each([
    ["stop", "sessions.abort"],
    ["clear", "sessions.reset"],
    ["compact", "sessions.compact"],
  ] as const)("rejects /%s without its exact operator scope", async (command, method) => {
    const host = resetHost(async () => true);
    host.hello = gatewayHelloForMethods([method], ["operator.read"]);
    host.chatRunId = command === "stop" ? "run-1" : null;
    const result = await dispatchChatSlashCommand(host, command, "");
    expect(result).toBe("failed");
    expect(host.request).not.toHaveBeenCalled();
    expect(host.sessions.reset).not.toHaveBeenCalled();
    expect(host.lastError).toBeTruthy();
  });

  it("propagates cancelled /new session creation", async () => {
    const host = makeChatHost({ createChatSession: async () => false });
    const result = await dispatchChatSlashCommand(host, "new", "");
    expect(result).toBe("cancelled");
  });

  it("cancels /clear before resetting a board-bearing session", async () => {
    const host = resetHost(async () => false);
    expect(await dispatchChatSlashCommand(host, "clear", "")).toBe("cancelled");
    expect(host.sessions.reset).not.toHaveBeenCalled();
  });

  it.each([
    ["run", "deferred", null],
    ["Gateway", "failed", "connection changed"],
    ["scope", "failed", "You don’t have permission to do this."],
  ] as const)(
    "does not clear when %s changes during confirmation",
    async (change, result, error) => {
      const { promise, resolve } = createDeferred<boolean>();
      const host = resetHost(() => promise);
      host.hello = gatewayHelloForMethods(["sessions.reset"]);
      const pending = dispatchChatSlashCommand(host, "clear", "");
      await vi.waitFor(() => expect(host.confirmConversationReset).toHaveBeenCalledOnce());
      if (change === "run") {
        host.chatRunId = "new-run";
      } else {
        if (change === "Gateway") {
          host.client = { request: vi.fn() } as unknown as GatewayBrowserClient;
          host.connectionEpoch += 1;
        }
        host.hello = gatewayHelloForMethods(["sessions.reset"], ["operator.write"]);
      }
      resolve(true);
      await expect(pending).resolves.toBe(result);
      expect(host.sessions.reset).not.toHaveBeenCalled();
      if (error) {
        expect(host.lastError).toContain(error);
      }
    },
  );
});

it.each([
  ["new", "newUnavailable"],
  ["fork", "forkUnavailable"],
])("routes /%s unavailable errors through the catalog", async (command, key) => {
  const host = makeChatHost();
  const translate = vi.spyOn(i18n, "t");
  try {
    await dispatchChatSlashCommand(host, command, "");
    expect(translate).toHaveBeenCalledWith(`chat.commandResults.${key}`, undefined);
    expect(host.chatError).toBe(i18n.t(`chat.commandResults.${key}`));
  } finally {
    translate.mockRestore();
  }
});
