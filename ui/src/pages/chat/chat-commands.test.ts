// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import { i18n } from "../../i18n/index.ts";
import { invalidateChatMetadataForSessionEvent } from "../../lib/chat/chat-metadata-cache.ts";
import { beginChatMetadataPublication } from "../../lib/chat/chat-metadata-store.ts";
import {
  SLASH_COMMANDS,
  getSlashCommandCategoryLabel,
  getSlashCommandDescription,
} from "../../lib/chat/commands.ts";
import {
  clearSlashCommandCache,
  invalidateSessionSlashCommands,
  refreshSlashCommands,
} from "../../lib/chat/slash-command-catalog.ts";
import { beginModelCatalogRead, publishModelCatalogResult } from "../../lib/model-catalog-cache.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
import { dispatchChatSlashCommand } from "./chat-commands.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { readChatSessionCommands, refreshChatCommands } from "./chat-session-commands.ts";
import type { ChatPageHost } from "./chat-state-host.ts";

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
    const returning = refresh("agent:main:alex");
    expect(commandByName("notes_alex")).toBeDefined();
    expect(commandByName("notes_sam")).toBeUndefined();
    await returning;
    expect(request).toHaveBeenCalledTimes(2);
    expect(commandByName("notes_alex")).toBeDefined();
  });
  it("retires in-flight commands after an explicit selection invalidation", async () => {
    const { client, request, refresh } = catalogFixture();
    const scope = { agentId: "main", sessionKey: "agent:main:shared" };
    const { promise: pending, resolve: settle } =
      createDeferred<ReturnType<typeof commandResult>>();
    request.mockImplementationOnce(async () => pending).mockResolvedValue(commandResult("new_pin"));
    const onResolved = vi.fn();
    const stale = refreshSlashCommands({ client, ...scope, onResolved });
    invalidateSessionSlashCommands(client, scope);
    await refresh(scope.sessionKey);
    settle(commandResult("old_pin"));
    await stale;
    await refresh(scope.sessionKey);
    expect(request).toHaveBeenCalledTimes(2);
    expect(commandByName("new_pin")).toBeDefined();
    expect(commandByName("old_pin")).toBeUndefined();
    expect(onResolved).not.toHaveBeenCalled();
  });

  it("retires all command variants and held replies on keyless cleanup, but not keyless delete", async () => {
    const { client, request } = catalogFixture();
    const held = createDeferred<ReturnType<typeof commandResult>>();
    const variants = [
      { sessionKey: "agent:main:one" },
      { sessionKey: "agent:main:one", sessionSkillScope: "worktree" },
      { sessionKey: "agent:main:two" },
    ];
    request.mockResolvedValue(commandResult("old_pin"));
    for (const scope of variants) {
      await refreshSlashCommands({ client, agentId: "main", ...scope });
    }
    request.mockReturnValueOnce(held.promise).mockResolvedValue(commandResult("new_pin"));
    const onResolved = vi.fn();
    const pending = refreshSlashCommands({
      client,
      agentId: "main",
      sessionKey: "agent:main:held",
      onResolved,
    });
    onTestFinished(async () => {
      held.resolve(commandResult("late_pin"));
      await pending;
    });
    invalidateChatMetadataForSessionEvent(client, { reason: "delete" }, {});
    await refreshSlashCommands({ client, agentId: "main", ...variants[0] });
    expect(commandByName("old_pin")).toBeDefined();
    invalidateChatMetadataForSessionEvent(client, { reason: "cleanup" }, {});
    expect(commandByName("old_pin")).toBeUndefined();
    held.resolve(commandResult("late_pin"));
    await pending;
    expect(onResolved).not.toHaveBeenCalled();
    for (const scope of variants) {
      await refreshSlashCommands({ client, agentId: "main", ...scope });
      expect(commandByName("new_pin")).toBeDefined();
      expect(commandByName("old_pin")).toBeUndefined();
      expect(commandByName("late_pin")).toBeUndefined();
    }
    expect(request).toHaveBeenCalledTimes(7);
  });

  it.each(["start", "reply"])("ignores a parked chat at command %s", async (phase) => {
    const { client, request, refresh } = catalogFixture();
    const parked = createDeferred<ReturnType<typeof commandResult>>();
    request.mockResolvedValueOnce(commandResult("draft_skill")).mockReturnValueOnce(parked.promise);
    await refresh();
    let presented = phase === "reply";
    const host = makeChatHost({
      client,
      sessionKey: "agent:main:parked",
      assistantAgentId: "main",
    }) as ChatPageHost;
    host.chatMetadataIsPresented = () => presented;
    const pending = refreshChatCommands(host);
    presented = false;
    parked.resolve(commandResult("parked_private_skill"));
    await pending;
    if (phase === "start") {
      expect(commandByName("draft_skill")).toBeDefined();
    }
    expect(commandByName("parked_private_skill")).toBeUndefined();
  });

  it("retires changed session pins without canceling an unrelated foreground read", async () => {
    const { client, request } = catalogFixture();
    const hello = {
      ...gatewayHelloForMethods(["commands.list"]),
      snapshot: {
        sessionDefaults: {
          defaultAgentId: "main",
          mainKey: "main",
          mainSessionKey: "agent:main:main",
        },
      },
    };
    vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    const scope = { agentId: "work", sessionKey: "main" };
    publishModelCatalogResult(beginModelCatalogRead(client, scope), scope, {
      models: [],
      sessionModelRevision: "same-selection",
    });
    const foreground = createDeferred<ReturnType<typeof commandResult>>();
    request
      .mockResolvedValueOnce(commandResult("old_pin"))
      .mockResolvedValueOnce(commandResult("new_pin"))
      .mockReturnValueOnce(foreground.promise)
      .mockResolvedValueOnce(commandResult("latest_pin"));
    const refresh = () => refreshSlashCommands({ client, ...scope });
    await refresh();
    const event = {
      agentId: "work",
      key: "agent:work:main",
      session: { key: "agent:work:main", sessionModelRevision: "same-selection" },
    };
    invalidateChatMetadataForSessionEvent(client, { ...event, reason: "message" }, { hello });
    await refresh();
    expect(request).toHaveBeenCalledOnce();
    invalidateChatMetadataForSessionEvent(client, { ...event, reason: "patch" }, { hello });
    expect(commandByName("old_pin")).toBeUndefined();
    await refresh();
    expect(commandByName("new_pin")).toBeDefined();
    const pending = refreshSlashCommands({
      client,
      agentId: "main",
      sessionKey: "agent:main:foreground",
    });
    invalidateChatMetadataForSessionEvent(client, { ...event, reason: "patch" }, { hello });
    foreground.resolve(commandResult("foreground_skill"));
    await pending;
    expect(commandByName("foreground_skill")).toBeDefined();
    await refresh();
    expect(commandByName("latest_pin")).toBeDefined();
    expect(commandByName("new_pin")).toBeUndefined();
    expect(commandByName("old_pin")).toBeUndefined();
  });

  it("keeps New session catalogs separate per selected project", async () => {
    const { client, request } = catalogFixture();
    request
      .mockResolvedValueOnce(commandResult("alpha_skill"))
      .mockResolvedValueOnce(commandResult("beta_skill"))
      .mockResolvedValueOnce(commandResult("personal_skill"))
      .mockResolvedValueOnce(commandResult("alpha_skill"));
    beginChatMetadataPublication(client, { agentId: "main" }).publish(commandResult("agent_only"));
    const refreshProject = (projectId?: string) =>
      refreshSlashCommands({ client, agentId: "main", projectId });
    await refreshProject("project-alpha");
    expect(commandByName("alpha_skill")).toBeDefined();
    await refreshProject("project-beta");
    expect(commandByName("beta_skill")).toBeDefined();
    expect(commandByName("alpha_skill")).toBeUndefined();
    await refreshProject();
    expect(commandByName("personal_skill")).toBeDefined();
    expect(commandByName("agent_only")).toBeUndefined();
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
      ["commands.list", { agentId: "main", includeArgs: true, scope: "text" }],
      projectRequest("project-alpha"),
    ]);
  });

  it("reads pinned session commands and refreshes them when its workspace changes", async () => {
    const { client, request } = catalogFixture();
    request
      .mockResolvedValueOnce(commandResult("pinned_skill"))
      .mockResolvedValueOnce(commandResult("alpha_session_skill"))
      .mockResolvedValueOnce(commandResult("rebound_session_skill"));
    const sessionKey = "agent:main:project-session";
    beginChatMetadataPublication(client, { agentId: "main", sessionKey }).publish(
      commandResult("agent_only"),
    );
    const projectId = "project-alpha";
    await refreshSlashCommands({ client, agentId: "main", sessionKey, projectId });
    expect(commandByName("pinned_skill")).toBeDefined();
    expect(commandByName("agent_only")).toBeUndefined();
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
    expect(request).toHaveBeenCalledTimes(3);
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
    const { client, request, refresh } = catalogFixture();
    request.mockRejectedValue(new Error("offline"));
    await refresh();
    await refresh();
    expect(request).toHaveBeenCalledTimes(2);
    expect(commandByName("help")).toMatchObject({ key: "help", executeLocal: true });

    const sessionKey = "agent:main:existing";
    const host = makeChatHost({ client, sessionKey, assistantAgentId: "main" }) as ChatPageHost;
    request.mockResolvedValueOnce(commandResult("retired_skill"));
    await refreshChatCommands(host);
    expect(readChatSessionCommands(host)).toContainEqual(
      expect.objectContaining({ name: "retired_skill" }),
    );
    invalidateSessionSlashCommands(client, { agentId: "main", sessionKey });
    await refreshChatCommands(host);
    expect(readChatSessionCommands(host)).not.toContainEqual(
      expect.objectContaining({ name: "retired_skill" }),
    );
    expect(readChatSessionCommands(host)).toContainEqual(
      expect.objectContaining({ name: "help", executeLocal: true }),
    );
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

  it("clears private commands and ignores late replies when the connection identity changes", async () => {
    const { client, request, refresh } = catalogFixture();
    const pending = createDeferred<ReturnType<typeof commandResult>>();
    request
      .mockResolvedValueOnce(commandResult("private_skill"))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(commandResult("current_profile_skill"));
    await refresh();
    const onResolved = vi.fn();
    const previous = refreshSlashCommands({ client, agentId: "main", onResolved });
    clearSlashCommandCache(client);
    expect(commandByName("private_skill")).toBeUndefined();
    await refresh();
    pending.resolve(commandResult("previous_profile_skill"));
    await previous;
    expect(onResolved).not.toHaveBeenCalled();
    expect(commandByName("current_profile_skill")).toBeDefined();
    expect(commandByName("previous_profile_skill")).toBeUndefined();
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
