import { expect, it, onTestFinished, vi } from "vitest";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { revalidateChatMetadata } from "../../lib/chat/chat-metadata-store.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { holdReconnectReply } from "../../test-helpers/reconnect-reply.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { makeChatPageHost } from "./chat-pending-inputs.test-support.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { reconcileRetainedReconnectReply } from "./chat-reconnect-reply-render.ts";
import { readRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { readChatSessionCommands, refreshChatCommands } from "./chat-session-commands.ts";
import { readChatRequiredWorkerInferenceProfileId, refreshPageChat } from "./chat-state-refresh.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it.each(["missing", "required", "unrestricted"] as const)(
  "keeps worker policy independent of command refresh after %s startup metadata",
  async (policy) => {
    const hello = gatewayHelloForMethods(["chat.startup", "chat.metadata", "commands.list"]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const required = { swarmEnabled: false, requiredWorkerInferenceProfileId: "worker" };
    const metadata = policy === "unrestricted" ? { swarmEnabled: false } : required;
    const startup = vi
      .fn()
      .mockResolvedValueOnce({
        messages: [],
        ...(policy === "missing" ? {} : { metadata }),
      })
      .mockResolvedValue({ messages: [], metadata: required });
    const commands = vi.fn().mockResolvedValue({ commands: [], revision: "commands" });
    const host = makeChatPageHost({
      sessionKey: "agent:main:active",
      hello,
      requestHandlers: { "chat.startup": startup, "chat.metadata": commands },
    });
    const client = host.client!;
    const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    onTestFinished(() => currentHello.mockRestore());
    const release = holdReconnectReply(client);
    await refreshPageChat(host, { startup: true, awaitHistory: true, deferBranches: true });
    expect(startup).toHaveBeenCalledTimes(1);
    expect(commands).not.toHaveBeenCalled();
    release();
    await waitForFast(() => expect(requestCalls(host.request, "models.list")).toHaveLength(1));
    if (policy === "missing") {
      await waitForFast(() => expect(readChatSessionCommands(host)).toBeDefined());
      expect(commands).toHaveBeenCalledTimes(1);
      expect(requestCalls(host.request, "chat.metadata")[0]?.[1]).toMatchObject({
        includeModels: false,
      });
    }
    const profile = policy === "unrestricted" ? undefined : "worker";
    expect(readChatRequiredWorkerInferenceProfileId(host)).toBe(profile);
    const scope = { agentId: "main", sessionKey: host.sessionKey };
    commands.mockRejectedValueOnce(new Error("Commands unavailable"));
    await expect(revalidateChatMetadata(client, scope)).rejects.toThrow("Commands unavailable");
    expect(readChatRequiredWorkerInferenceProfileId(host)).toBe(profile);
    await revalidateChatMetadata(client, scope);
    expect(readChatRequiredWorkerInferenceProfileId(host)).toBe(profile);
    expect(startup).toHaveBeenCalledTimes(policy === "missing" ? 2 : 1);
    expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
    expect(requestCalls(host.request, "models.list")).toHaveLength(1);
  },
);

it.each([true, false])(
  "keeps full reconnect commands on demand only with startup metadata (present: %s)",
  async (present) => {
    const hello = gatewayHelloForMethods(["chat.startup", "chat.metadata", "commands.list"]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const host = makeChatPageHost({
      sessionKey: "agent:main:active",
      hello,
      requestHandlers: {
        "chat.startup": {
          messages: [],
          ...(present
            ? { metadata: { swarmEnabled: false, requiredWorkerInferenceProfileId: "worker" } }
            : {}),
        },
        "chat.metadata": { commands: [], revision: "fallback" },
        "commands.list": { commands: [] },
      },
    });
    const currentHello = vi.spyOn(host.client!, "hello", "get").mockReturnValue(hello);
    onTestFinished(() => {
      currentHello.mockRestore();
    });
    const release = holdReconnectReply(host.client!);
    await refreshPageChat(host, { startup: true, awaitHistory: true, deferBranches: true });
    expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
    release();
    await waitForFast(() => expect(requestCalls(host.request, "models.list")).toHaveLength(1));
    expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
    if (present) {
      expect(readChatRequiredWorkerInferenceProfileId(host)).toBe("worker");
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
      expect(readChatSessionCommands(host)).toBeUndefined();
      await refreshChatCommands(host);
      expect(requestCalls(host.request, "commands.list")).toHaveLength(1);
    } else {
      await waitForFast(() => expect(readChatSessionCommands(host)).toBeDefined());
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(1);
    }
  },
);

it.each([false, true])(
  "keeps the startup worker profile when commands are omitted (reconnecting: %s)",
  async (reconnecting) => {
    const message = { role: "assistant", content: "The train leaves at noon." };
    const facts = { swarmEnabled: false, requiredWorkerInferenceProfileId: "worker" };
    const host = makeChatPageHost({
      sessionKey: "agent:main:active",
      hello: gatewayHelloForMethods(["chat.metadata", "chat.startup"], []),
      requestHandlers: {
        "chat.startup": { messages: [message], metadata: facts },
        "chat.metadata": { commands: [], revision: "commands-1" },
      },
    });
    const release = reconnecting ? holdReconnectReply(host.client!) : undefined;
    await refreshPageChat(host, { startup: true, awaitHistory: true, deferBranches: true });
    expect(host.chatMessages).toEqual([message]);
    expect(readChatRequiredWorkerInferenceProfileId(host)).toBe("worker");
    expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
    if (release) {
      expect(requestCalls(host.request, "models.list")).toHaveLength(0);
      release();
      await waitForFast(() => expect(readChatSessionCommands(host)).toBeDefined());
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(1);
      expect(readChatRequiredWorkerInferenceProfileId(host)).toBe("worker");
    }
    expect(requestCalls(host.request, "models.list")).toHaveLength(1);
  },
);

it.each([
  [false, "ready"],
  [true, "ready"],
  [false, "initializing"],
  [true, "initializing"],
  [false, "replacement"],
  [true, "roster only"],
] as const)(
  "paints a previously accepted turn recovered through history before resuming startup (newer turn: %s, storage: %s)",
  async (newer, storage) => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const paintFrame = () => {
      const pendingFrames = [...frames.values()];
      frames.clear();
      for (const callback of pendingFrames) {
        callback(performance.now());
      }
    };
    const sessionKey = "agent:main:commute";
    const sessionId = "accepted-train";
    const runId = "before-disconnect";
    const host = makeChatHost({
      connected: false,
      sessionKey,
      currentSessionId: sessionId,
      chatRunId: storage === "roster only" ? null : runId,
      requestHandlers: {
        "chat.startup": {
          messages: [
            {
              role: "user",
              content: "When is my train?",
              __openclaw: { id: "question", seq: 1, idempotencyKey: runId + ":user" },
            },
            {
              role: "assistant",
              content: "The train leaves at noon.",
              stopReason: "stop",
              __openclaw: { id: "reply", seq: 2, runId, runTerminal: true },
            },
            ...(newer
              ? [
                  {
                    role: "user",
                    content: "Is it on time?",
                    __openclaw: { id: "other-question", seq: 3, idempotencyKey: "other-run:user" },
                  },
                  {
                    role: "assistant",
                    content: "Yes.",
                    stopReason: "stop",
                    __openclaw: {
                      id: "other-answer",
                      seq: 4,
                      runId: "other-run",
                      runTerminal: true,
                    },
                  },
                ]
              : []),
          ],
          sessionInfo: {
            key: sessionKey,
            kind: "direct",
            sessionId,
            updatedAt: 2,
            status: "done",
            hasActiveRun: false,
            lastRunId: newer ? "other-run" : runId,
            activeLeafEntryId: newer ? "other-answer" : "reply",
          },
        },
      },
    });
    const client = host.client!;
    let ready = storage === "ready";
    let account = "original";
    Object.defineProperties(client, {
      recoveryScopeReady: { configurable: true, get: () => ready },
      recoveryScope: { configurable: true, get: () => account },
      offlineRecoveryScope: { configurable: true, get: () => account },
    });
    const row = {
      key: sessionKey,
      kind: "direct" as const,
      sessionId,
      updatedAt: 1,
      hasActiveRun: storage === "roster only",
      activeRunIds: [runId],
    };
    const bootstrap = createConnectionBootstrapCoordinator();
    onTestFinished(() => bootstrap.reset());
    bootstrap.setForegroundRoute(sessionKey);
    bootstrap.setForegroundPane(host, {
      sessionKey,
      client,
      ready: true,
      replyHost: host,
      replyRunId: () => reconnectChatRunId(host, row),
      replyScope: () =>
        host.connected && !client.recoveryScopeReady
          ? undefined
          : { ownerKey: outboxOwnerKey(host), sessionId },
    });
    bootstrap.prioritizeReconnect(client);
    host.connected = true;
    host.connectionEpoch += 1;
    bootstrap.synchronize({ client, connected: true });
    host.transcriptLoadingChanged = () => {
      reconcileRetainedReconnectReply(host);
      bootstrap.reconcileReply(host);
    };
    const inventory = vi.fn(async () => {});
    const background = bootstrap.run("models", inventory, { background: true });
    expect(host.chatQueue).toEqual([]);
    expect(inventory).not.toHaveBeenCalled();
    if (storage === "roster only") {
      expect(readRetainedReconnectReply(host)).toBeUndefined();
      row.hasActiveRun = false;
    }
    await loadChatHistory(host, { startup: true });
    expect(host.chatRunId).toBeNull();
    expect(host.chatMessages.map(extractText)).toContain("The train leaves at noon.");
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(inventory).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(frames.size).toBeGreaterThan(0));
    if (storage === "replacement") {
      account = "new-account";
    }
    ready = true;
    bootstrap.reconcileReply(host);
    if (storage === "replacement") {
      expect(readRetainedReconnectReply(host)).toBeUndefined();
      await background;
      expect(inventory).toHaveBeenCalledOnce();
      return;
    }
    expect(inventory).not.toHaveBeenCalled();
    paintFrame();
    expect(inventory).not.toHaveBeenCalled();
    paintFrame();
    await background;
    expect(inventory).toHaveBeenCalledOnce();
  },
);
