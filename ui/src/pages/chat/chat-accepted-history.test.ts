import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { handleShellMetadataEvent } from "../../app/app-shell-metadata.ts";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import {
  chatMetadataCache,
  invalidateChatMetadataStore,
} from "../../lib/chat/chat-metadata-cache.ts";
import {
  beginChatMetadataPublication,
  revalidateChatMetadata,
  subscribeChatMetadata,
} from "../../lib/chat/chat-metadata-store.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { holdReconnectReply } from "../../test-helpers/reconnect-reply.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { replaceChatOutboxQueue } from "./chat-outbox-queue.ts";
import { createTestChatPane, nativeHistoryMessage } from "./chat-pane-history.test-support.ts";
import { makeChatPageHost } from "./chat-pending-inputs.test-support.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import { reconnectChatRunId } from "./chat-queue-reconnect.ts";
import { reconcileRetainedReconnectReply } from "./chat-reconnect-reply-render.ts";
import { readRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { readChatSessionCommands, refreshChatCommands } from "./chat-session-commands.ts";
import {
  readChatRequiredWorkerInferenceProfileId,
  refreshChatMetadata,
  refreshChatModelCatalogOnDemand,
  refreshPageChat,
  retireChatMetadataRequests,
} from "./chat-state-refresh.ts";
import { emitGatewayEvent } from "./chat-state.test-support.ts";
import { groupsOf, messagesOf } from "./chat-thread-fixtures.test-support.ts";
import { buildItems } from "./chat-thread.test-support.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it.each(["live", "older", "reconnect", "hidden", "literal"] as const)(
  "loads a sent skill after plain startup on %s transcript publication",
  async (mode) => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    const hello = gatewayHelloForMethods([
      "chat.startup",
      "chat.metadata",
      "chat.history",
      "models.list",
    ]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const text = "Review $agent_transcript now";
    const metadata = createDeferred<unknown>();
    const reconciliation = createDeferred<unknown>();
    const request = makeRequestMock({
      "chat.startup": {
        messages: [nativeHistoryMessage(3, "Plain prompt"), nativeHistoryMessage(4, text)],
        ...(mode === "older"
          ? { hasMore: true, olderCursor: "older", totalMessages: 4 }
          : { hasMore: false }),
        metadata: { swarmEnabled: false },
      },
      "chat.history":
        mode === "older"
          ? {
              messages: [nativeHistoryMessage(1, text), nativeHistoryMessage(2)],
              hasMore: false,
              totalMessages: 4,
            }
          : () => reconciliation.promise,
      "chat.metadata": () => metadata.promise,
    });
    const client = createTestGatewayClient(request);
    const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    onTestFinished(() => currentHello.mockRestore());
    const { state, pane } = createTestChatPane({ client });
    state.hello = hello;
    let shown = true;
    state.chatMetadataIsPresented = () => shown;
    const release = mode === "reconnect" ? holdReconnectReply(client) : undefined;
    const deliver = (seq: number, content: string) =>
      emitGatewayEvent(state, "session.message", {
        sessionKey: state.sessionKey,
        messageId: "remote-" + seq,
        messageSeq: seq,
        message: nativeHistoryMessage(seq, content),
      });
    const reads = () => requestCalls(request, "chat.metadata");
    try {
      await refreshPageChat(state, { startup: true, awaitHistory: true, deferBranches: true });
      expect(state.chatMessages.map(extractText)).toEqual(["Plain prompt", text]);
      expect(reads()).toHaveLength(0);
      shown = mode !== "hidden";
      const target =
        mode === "literal" ? "Escape \\$agent_transcript and `$agent_transcript`" : text;
      if (mode === "older") {
        expect(await pane.loadOlderMessages(false)).toBe(true);
      } else {
        deliver(5, target);
      }
      expect(extractText(state.chatMessages.at(mode === "older" ? 0 : -1))).toBe(target);
      await vi.dynamicImportSettled();
      expect(requestCalls(request, "chat.history")).toHaveLength(1);
      if (mode === "older") {
        expect(requestCalls(request, "chat.history")[0]?.[1]).toMatchObject({ cursor: "older" });
      }
      if (mode === "literal") {
        expect(state.chatMessages.map(extractText)).toEqual(["Plain prompt", text, target]);
      }
      if (mode === "literal" || !shown || release) {
        expect(reads()).toHaveLength(0);
      }
      if (mode === "literal") {
        return;
      }
      release?.();
      if (!shown) {
        shown = true;
        void refreshChatMetadata(state);
      }
      await waitForFast(() => expect(reads()).toHaveLength(1));
      deliver(7, text);
      metadata.resolve({
        commands: [
          {
            name: "agent_transcript",
            description: "Review",
            scope: "text",
            source: "skill",
            skillDisplayName: "Agent Transcript",
            skillReferenceable: true,
            acceptsArgs: false,
          },
        ],
      });
      await waitForFast(() =>
        expect(
          readChatSessionCommands(state)?.find((c) => c.name === "agent_transcript")
            ?.skillDisplayName,
        ).toBe("Agent Transcript"),
      );
      expect(reads()).toHaveLength(1);
      expect(requestCalls(request, "commands.list")).toHaveLength(0);
      expect(requestCalls(request, "models.list")).toHaveLength(1);
    } finally {
      reconciliation.resolve({ messages: state.chatMessages });
      metadata.resolve({ commands: [] });
      retireChatMetadataRequests(state);
    }
  },
);

it.each([
  "reject",
  "missing",
  "reconnect",
  "unchanged",
  "hidden",
  "replaced",
  "switched",
  "superseded",
] as const)(
  "rechecks only changed skill rows after an unfinished metadata read (%s)",
  async (mode) => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    const hello = gatewayHelloForMethods([
      "chat.startup",
      "chat.metadata",
      "chat.history",
      "models.list",
    ]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const first = createDeferred<unknown>();
    const history = createDeferred<unknown>();
    const text = "Review $agent_transcript now";
    const metadata = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({
        commands: [
          {
            name: "agent_transcript",
            description: "Review",
            scope: "text",
            source: "skill",
            skillDisplayName: "Agent Transcript",
            skillReferenceable: true,
            acceptsArgs: false,
          },
        ],
      });
    const request = makeRequestMock({
      "chat.startup": {
        messages: [nativeHistoryMessage(1, "$agent_transcript"), nativeHistoryMessage(2)],
        metadata: { swarmEnabled: false },
      },
      "chat.history": () => history.promise,
      "chat.metadata": metadata,
    });
    const client = createTestGatewayClient(request);
    const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    const { state } = createTestChatPane({ client });
    state.hello = hello;
    let shown = true;
    state.chatMetadataIsPresented = () => shown;
    try {
      await refreshPageChat(state, { startup: true, awaitHistory: true, deferBranches: true });
      await waitForFast(() => expect(metadata).toHaveBeenCalledOnce());
      const original = state.chatMessages;
      if (mode !== "unchanged") {
        emitGatewayEvent(state, "session.message", {
          sessionKey: state.sessionKey,
          messageId: "remote-3",
          messageSeq: 3,
          message: nativeHistoryMessage(3, text),
        });
        expect(state.chatMessages).not.toBe(original);
        expect(extractText(state.chatMessages.at(-1))).toBe(text);
      }
      await vi.dynamicImportSettled();
      expect(metadata).toHaveBeenCalledOnce();
      const release = mode === "reconnect" ? holdReconnectReply(client) : undefined;
      if (mode === "hidden") {
        shown = false;
      } else if (mode === "replaced") {
        state.chatMessages = [nativeHistoryMessage(1, "Plain replacement")];
      } else if (mode === "switched") {
        state.sessionKey = "agent:main:other";
      } else if (mode === "superseded") {
        beginChatMetadataPublication(client, { agentId: "main", sessionKey: state.sessionKey });
      }
      if (mode === "missing") {
        first.resolve({});
      } else {
        first.reject(new Error("Metadata unavailable"));
      }
      await vi.dynamicImportSettled();
      if (release) {
        expect(metadata).toHaveBeenCalledOnce();
        release();
      }
      if (mode === "unchanged") {
        state.chatToolMessages = [];
        expect(state.chatMessages).toBe(original);
      }
      await vi.dynamicImportSettled();
      const retry = mode === "reject" || mode === "missing" || mode === "reconnect";
      expect(metadata).toHaveBeenCalledTimes(retry ? 2 : 1);
      if (retry) {
        const commands = readChatSessionCommands(state);
        const accepted = state.chatMessages.at(-1);
        expect(extractText(accepted)).toBe(text);
        for (const query of [text, "Review Agent Transcript now"]) {
          expect(compileTranscriptSearch(query).matches?.(accepted, undefined, commands)).toBe(
            true,
          );
        }
        expect(metadata).toHaveBeenCalledTimes(2);
      }
      expect(requestCalls(request, "commands.list")).toHaveLength(0);
      expect(requestCalls(request, "models.list")).toHaveLength(1);
    } finally {
      history.resolve({ messages: state.chatMessages });
      first.resolve({ commands: [] });
      currentHello.mockRestore();
      retireChatMetadataRequests(state);
    }
  },
);

it("settles changed skill rows before model discovery finishes", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  const hello = gatewayHelloForMethods([
    "chat.startup",
    "chat.metadata",
    "chat.history",
    "models.list",
  ]);
  hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
  const models = createDeferred<unknown>();
  const first = createDeferred<unknown>();
  const history = createDeferred<unknown>();
  const text = "Review $agent_transcript now";
  const metadata = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({
      commands: [
        {
          name: "agent_transcript",
          description: "Review",
          scope: "text",
          source: "skill",
          skillDisplayName: "Agent Transcript",
          skillReferenceable: true,
          acceptsArgs: false,
        },
      ],
    });
  const request = makeRequestMock({
    "chat.startup": {
      messages: [nativeHistoryMessage(1, "$agent_transcript"), nativeHistoryMessage(2)],
      metadata: { swarmEnabled: false, requiredWorkerInferenceProfileId: "worker" },
    },
    "chat.history": () => history.promise,
    "chat.metadata": metadata,
    "models.list": () => models.promise,
  });
  const client = createTestGatewayClient(request);
  const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
  const { state } = createTestChatPane({ client });
  state.hello = hello;
  try {
    await refreshPageChat(state, { startup: true, awaitHistory: true, deferBranches: true });
    await waitForFast(() => expect(metadata).toHaveBeenCalledOnce());
    expect(requestCalls(request, "models.list")).toHaveLength(1);
    emitGatewayEvent(state, "session.message", {
      sessionKey: state.sessionKey,
      messageId: "remote-3",
      messageSeq: 3,
      message: nativeHistoryMessage(3, text),
    });
    const accepted = state.chatMessages.at(-1);
    expect(extractText(accepted)).toBe(text);
    await vi.dynamicImportSettled();
    expect(metadata).toHaveBeenCalledOnce();
    first.reject(new Error("Metadata unavailable"));
    await waitForFast(() => expect(metadata).toHaveBeenCalledTimes(2));
    await waitForFast(() => expect(readChatSessionCommands(state)).toBeDefined());
    expect(state.chatModelsLoading).toBe(true);
    expect(readChatRequiredWorkerInferenceProfileId(state)).toBe("worker");
    for (const query of [text, "Review Agent Transcript now"]) {
      expect(
        compileTranscriptSearch(query).matches?.(
          accepted,
          undefined,
          readChatSessionCommands(state),
        ),
      ).toBe(true);
    }
    models.resolve({ models: [] });
    await waitForFast(() => expect(state.chatModelsLoading).toBe(false));
    expect(metadata).toHaveBeenCalledTimes(2);
    expect(requestCalls(request, "models.list")).toHaveLength(1);
    expect(requestCalls(request, "commands.list")).toHaveLength(0);
  } finally {
    models.resolve({ models: [] });
    first.resolve({ commands: [] });
    history.resolve({ messages: state.chatMessages });
    currentHello.mockRestore();
    retireChatMetadataRequests(state);
  }
});

it.each(["startup", "late", "retry", "removed", "local", "excluded"] as const)(
  "tracks visible pending skill references independently of history (%s)",
  async (mode) => {
    const hello = gatewayHelloForMethods([
      "chat.startup",
      "chat.metadata",
      "commands.list",
      "models.list",
    ]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const text = "Review $agent_transcript now";
    const input = (id: string, content = text) => ({
      id,
      runId: id,
      acceptedAt: 100,
      state: "queued" as const,
      message: { role: "user", content, timestamp: 100 },
    });
    const items =
      mode === "excluded"
        ? [
            input("duplicate"),
            { ...input("hidden"), message: { role: "user", content: text, display: false } },
            { ...input("composer"), queued: true },
            { ...input("retired"), state: "interrupted" },
            { ...input("revoked"), state: "cancelled", endCause: "revoked" },
            input("literal", "Escape \\$agent_transcript and `$agent_transcript`"),
          ]
        : mode === "local" || mode === "late"
          ? []
          : [input("first")];
    const first = createDeferred<unknown>();
    const metadata = vi.fn().mockResolvedValue({
      commands: [
        {
          name: "agent_transcript",
          description: "Review",
          scope: "text",
          source: "skill",
          skillDisplayName: "Agent Transcript",
          skillReferenceable: true,
          acceptsArgs: false,
        },
      ],
    });
    if (mode === "retry") {
      metadata.mockReturnValueOnce(first.promise);
    }
    const host = makeChatPageHost({
      sessionKey: "agent:main:active",
      hello,
      requestHandlers: {
        "chat.startup": {
          messages:
            mode === "excluded"
              ? [
                  {
                    role: "user",
                    content: "Committed instead",
                    __openclaw: { id: "duplicate", seq: 1 },
                  },
                ]
              : [],
          pendingInputs: { items, total: items.length },
          metadata: { swarmEnabled: false },
        },
        "chat.metadata": metadata,
      },
    });
    const client = host.client!;
    const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    const release = mode === "removed" ? holdReconnectReply(client) : undefined;
    onTestFinished(() => {
      release?.();
      first.resolve({ commands: [] });
      currentHello.mockRestore();
      retireChatMetadataRequests(host);
    });
    await refreshPageChat(host, { startup: true, awaitHistory: true, deferBranches: true });
    await vi.dynamicImportSettled();
    const history = host.chatMessages;
    expect(history).toHaveLength(mode === "excluded" ? 1 : 0);
    expect(getChatPendingInputs(host)?.page.items).toHaveLength(items.length);
    if (mode === "retry" || mode === "late") {
      expect(metadata).toHaveBeenCalledTimes(mode === "retry" ? 1 : 0);
      applyChatPendingInputs(host, { items: [input("replacement")], total: 1 });
      if (mode === "retry") {
        first.reject(new Error("Metadata unavailable"));
      }
    } else if (mode === "removed") {
      applyChatPendingInputs(host, { items: [], total: 0 });
      release?.();
    } else if (mode === "local" || mode === "excluded") {
      replaceChatOutboxQueue(host, [
        {
          id: "local",
          text,
          createdAt: 100,
          sendAttempts: mode === "local" ? 1 : 0,
          sendState: "sending",
        },
      ]);
    }
    await vi.dynamicImportSettled();
    expect(host.chatMessages).toBe(history);
    expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
    if (mode === "removed" || mode === "excluded") {
      expect(metadata).not.toHaveBeenCalled();
      return;
    }
    const reads = mode === "retry" ? 2 : 1;
    expect(metadata).toHaveBeenCalledTimes(reads);
    for (const searchQuery of [text, "Review Agent Transcript now"]) {
      const thread = buildItems({
        messages: history,
        queue: host.chatQueue,
        pendingInputs: getChatPendingInputs(host)?.page.items,
        skillCommands: readChatSessionCommands(host),
        searchOpen: true,
        searchQuery,
      });
      expect(messagesOf(groupsOf(thread)).map(extractText)).toEqual([text]);
    }
    expect(metadata).toHaveBeenCalledTimes(reads);
    expect(requestCalls(host.request, "models.list")).toHaveLength(1);
  },
);

it.each(["sessions_create", "sessions_spawn", "hidden"] as const)(
  "loads scoped labels for visible parent-agent prompts only (%s)",
  async (mode) => {
    const hello = gatewayHelloForMethods(["chat.startup", "chat.metadata", "commands.list"]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const prompt = {
      role: "user",
      content: "Review $agent_transcript now",
      provenance: {
        kind: "inter_session",
        sourceTool: mode === "hidden" ? "sessions_spawn" : mode,
        sourceSessionKey: "agent:parent:main",
      },
    };
    const messages =
      mode === "hidden"
        ? [
            { ...prompt, content: "[message_id: $agent_transcript]\nPlain prompt" },
            { ...prompt, content: "Escape \\$agent_transcript and `$agent_transcript`" },
            { ...prompt, display: false },
            { ...prompt, role: "assistant" },
            { ...prompt, toolCallId: "tool" },
            { ...prompt, provenance: { kind: "internal_system", sourceTool: "restart" } },
          ]
        : [prompt];
    const host = makeChatPageHost({
      sessionKey: "agent:worker:example-child",
      hello,
      requestHandlers: {
        "chat.startup": { messages, metadata: { swarmEnabled: false } },
        "chat.metadata": {
          commands: [
            {
              name: "agent_transcript",
              description: "Review",
              scope: "text",
              source: "skill",
              skillReferenceable: true,
              skillDisplayName: "Agent Transcript",
              acceptsArgs: false,
            },
          ],
        },
      },
    });
    const currentHello = vi.spyOn(host.client!, "hello", "get").mockReturnValue(hello);
    onTestFinished(() => {
      currentHello.mockRestore();
      retireChatMetadataRequests(host);
    });
    await refreshPageChat(host, { startup: true, awaitHistory: true, deferBranches: true });
    await vi.dynamicImportSettled();
    expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
    if (mode === "hidden") {
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
      return;
    }
    expect(requestCalls(host.request, "chat.metadata").map(([, params]) => params)).toEqual([
      { agentId: "worker", includeModels: false },
    ]);
    const accepted = host.chatMessages[0];
    const commands = readChatSessionCommands(host);
    expect(extractText(accepted)).toBe(prompt.content);
    for (const query of [prompt.content, "Review Agent Transcript now"]) {
      expect(compileTranscriptSearch(query).matches?.(accepted, undefined, commands)).toBe(true);
    }
  },
);

it("loads later transcript skill labels after a failed slash catalog request", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  const hello = gatewayHelloForMethods([
    "chat.startup",
    "chat.metadata",
    "chat.history",
    "commands.list",
    "models.list",
  ]);
  hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
  const reconciliation = createDeferred<unknown>();
  const metadata = createDeferred<unknown>();
  const request = makeRequestMock({
    "chat.startup": {
      messages: [nativeHistoryMessage(3, "Plain prompt")],
      metadata: { swarmEnabled: false },
    },
    "chat.history": () => reconciliation.promise,
    "chat.metadata": () => metadata.promise,
    "commands.list": () => Promise.reject(new Error("Catalog unavailable")),
    "models.list": { models: [] },
  });
  const client = createTestGatewayClient(request);
  const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
  const { state } = createTestChatPane({ client });
  state.hello = hello;
  try {
    await refreshPageChat(state, { startup: true, awaitHistory: true, deferBranches: true });
    await refreshChatCommands(state);
    expect(requestCalls(request, "commands.list")).toHaveLength(1);
    expect(requestCalls(request, "chat.metadata")).toHaveLength(0);
    emitGatewayEvent(state, "session.message", {
      sessionKey: state.sessionKey,
      messageId: "remote-5",
      messageSeq: 5,
      message: nativeHistoryMessage(5, "Review $agent_transcript now"),
    });
    await waitForFast(() => expect(requestCalls(request, "chat.metadata")).toHaveLength(1));
    metadata.resolve({
      commands: [
        {
          name: "agent_transcript",
          description: "Review",
          scope: "text",
          source: "skill",
          skillDisplayName: "Agent Transcript",
          skillReferenceable: true,
          acceptsArgs: false,
        },
      ],
    });
    await waitForFast(() =>
      expect(
        readChatSessionCommands(state)?.find((command) => command.name === "agent_transcript")
          ?.skillDisplayName,
      ).toBe("Agent Transcript"),
    );
    expect(requestCalls(request, "chat.metadata")).toHaveLength(1);
  } finally {
    metadata.resolve({ commands: [] });
    reconciliation.resolve({ messages: state.chatMessages });
    currentHello.mockRestore();
    retireChatMetadataRequests(state);
  }
});

it.each([
  "replace",
  "failed",
  "other-agent",
  "catalog",
  "plain",
  "session",
  "epoch",
  "retired",
] as const)("coalesces command invalidation during the first skill lookup (%s)", async (mode) => {
  const hello = gatewayHelloForMethods(["chat.startup", "chat.metadata", "models.list"]);
  hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
  const text = mode === "plain" ? "Plain prompt" : "Review $agent_transcript now";
  const first = createDeferred<unknown>();
  const metadata = vi.fn().mockReturnValueOnce(first.promise);
  if (mode === "failed") {
    metadata.mockRejectedValue(new Error("Commands unavailable"));
  } else {
    metadata.mockResolvedValue({
      commands: [
        {
          name: "agent_transcript",
          source: "skill",
          skillReferenceable: true,
          skillDisplayName: "Agent Transcript",
          description: "Review",
          scope: "text",
          acceptsArgs: false,
        },
      ],
    });
  }
  const host = makeChatPageHost({
    sessionKey: "agent:main:active",
    hello,
    requestHandlers: {
      "chat.startup": {
        messages: [nativeHistoryMessage(1, text)],
        metadata: { swarmEnabled: false },
      },
      "chat.metadata": metadata,
    },
  });
  const client = host.client!;
  const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
  onTestFinished(() => {
    first.resolve({ commands: [] });
    currentHello.mockRestore();
    retireChatMetadataRequests(host);
  });
  const context = createInitializationContext(client);
  await refreshPageChat(host, { startup: true, awaitHistory: true, deferBranches: true });
  const rows = host.chatMessages;
  const initial = mode === "plain" ? 0 : 1;
  expect(metadata).toHaveBeenCalledTimes(initial);
  for (let i = 0; i < 2; i++) {
    handleShellMetadataEvent(context, {
      type: "event",
      event: "chat.metadata.changed",
      payload: {
        agentId: mode === "other-agent" ? "other" : "main",
        commandsChanged: mode !== "catalog",
        modelCatalogChanged: mode === "catalog",
        authChanged: false,
      },
    });
  }
  expect(metadata).toHaveBeenCalledTimes(initial);
  if (mode === "session") {
    host.sessionKey = "agent:main:other";
  } else if (mode === "epoch") {
    host.connectionEpoch += 1;
  } else if (mode === "retired") {
    retireChatMetadataRequests(host);
  }
  if (mode === "catalog" || mode === "other-agent") {
    first.reject(new Error("First lookup unavailable"));
  } else {
    first.resolve({ commands: [] });
  }
  await vi.dynamicImportSettled();
  expect(host.chatMessages).toBe(rows);
  expect(metadata).toHaveBeenCalledTimes(mode === "replace" || mode === "failed" ? 2 : initial);
  const commands = readChatSessionCommands(host);
  if (mode === "replace") {
    for (const query of [text, "Review Agent Transcript now"]) {
      expect(compileTranscriptSearch(query).matches?.(rows[0], undefined, commands)).toBe(true);
    }
    expect(metadata).toHaveBeenCalledTimes(2);
  } else {
    expect(commands).toBeUndefined();
  }
  expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
});

it.each([false, true])(
  "keeps later skill demand after metadata invalidation (held: %s)",
  async (held) => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    const hello = gatewayHelloForMethods([
      "chat.startup",
      "chat.metadata",
      "chat.history",
      "models.list",
    ]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const reconciliation = createDeferred<unknown>();
    const metadata = createDeferred<unknown>();
    const request = makeRequestMock({
      "chat.startup": {
        messages: [nativeHistoryMessage(3, held ? "Review $agent_transcript now" : "Plain prompt")],
        metadata: { swarmEnabled: false },
      },
      "chat.history": () => reconciliation.promise,
      "chat.metadata": () => metadata.promise,
      "models.list": { models: [] },
    });
    const client = createTestGatewayClient(request);
    const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    const { state } = createTestChatPane({ client });
    state.hello = hello;
    const release = held ? holdReconnectReply(client) : undefined;
    try {
      await refreshPageChat(state, { startup: true, awaitHistory: true, deferBranches: true });
      if (held) {
        state.chatMessages = [nativeHistoryMessage(1, "Plain prompt")];
      }
      invalidateChatMetadataStore(
        client,
        { agentId: "main", sessionKey: state.sessionKey },
        undefined,
        "preserve",
      );
      release?.();
      await vi.dynamicImportSettled();
      expect(requestCalls(request, "chat.metadata")).toHaveLength(0);
      emitGatewayEvent(state, "session.message", {
        sessionKey: state.sessionKey,
        messageId: "remote-5",
        messageSeq: 5,
        message: nativeHistoryMessage(5, "Review $agent_transcript now"),
      });
      await waitForFast(() => expect(requestCalls(request, "chat.metadata")).toHaveLength(1));
      expect(requestCalls(request, "commands.list")).toHaveLength(0);
    } finally {
      release?.();
      metadata.resolve({ commands: [] });
      reconciliation.resolve({ messages: state.chatMessages });
      currentHello.mockRestore();
      retireChatMetadataRequests(state);
    }
  },
);

it.each([
  "current",
  "reconnect",
  "switched",
  "retry",
  "retry-metadata",
  "literal",
  "cached",
  "other-session",
  "hidden",
] as const)(
  "loads scoped sent skill labels only for accepted user references (%s)",
  async (mode) => {
    const hello = gatewayHelloForMethods(["chat.startup", "chat.metadata", "commands.list"]);
    hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    const text = "Review $agent_transcript now";
    const messages =
      mode === "literal"
        ? [
            { role: "assistant", content: text },
            {
              role: "user",
              content: "Check `$agent_transcript` and \\$agent_transcript, $HOME, $42",
            },
            { role: "user", content: "/help $agent_transcript" },
          ]
        : [{ role: "user", content: [{ type: "text", text }] }];
    const commands = [
      {
        name: "agent_transcript",
        source: "skill" as const,
        skillReferenceable: true,
        skillDisplayName: "Agent Transcript",
        description: "Review a conversation",
        scope: "text" as const,
        acceptsArgs: false,
      },
    ];
    const metadata = createDeferred<unknown>();
    let metadataReads = 0;
    const host = makeChatPageHost({
      sessionKey: "agent:main:active",
      hello,
      requestHandlers: {
        "chat.startup": { messages, metadata: { swarmEnabled: false } },
        "chat.metadata": () =>
          mode === "retry-metadata" && metadataReads++ > 0 ? { commands } : metadata.promise,
        "commands.list": { commands },
      },
    });
    const client = host.client!;
    const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    onTestFinished(() => {
      metadata.resolve({ commands });
      currentHello.mockRestore();
      retireChatMetadataRequests(host);
    });
    if (mode === "cached" || mode === "other-session") {
      beginChatMetadataPublication(client, {
        agentId: "main",
        sessionKey: mode === "cached" ? host.sessionKey : "agent:main:other",
      }).publish({ commands });
    }
    let presented = mode !== "hidden";
    host.chatMetadataIsPresented = () => presented;
    const release = mode === "reconnect" ? holdReconnectReply(client) : undefined;
    await refreshPageChat(host, { startup: true, awaitHistory: true, deferBranches: true });
    expect(host.chatMessages.map(extractText)).toEqual(messages.map(extractText));
    if (mode === "cached") {
      expect(
        readChatSessionCommands(host)?.find((command) => command.name === "agent_transcript")
          ?.skillDisplayName,
      ).toBe("Agent Transcript");
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
      expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
      return;
    }
    expect(readChatSessionCommands(host)).toBeUndefined();
    if (mode === "hidden") {
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
      expect(requestCalls(host.request, "models.list")).toHaveLength(0);
      presented = true;
      void refreshChatMetadata(host);
    }
    if (release) {
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
      release();
    }
    await waitForFast(() => expect(requestCalls(host.request, "models.list")).toHaveLength(1));
    expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
    if (mode === "literal") {
      expect(requestCalls(host.request, "chat.metadata")).toHaveLength(0);
      return;
    }
    expect(requestCalls(host.request, "chat.metadata").map(([, params]) => params)).toEqual([
      { agentId: "main", includeModels: false },
    ]);
    if (mode === "switched") {
      host.sessionKey = "agent:main:another";
    }
    if (mode === "retry" || mode === "retry-metadata") {
      const refresh = Array.from(chatMetadataCache.get(client)?.entries.values() ?? []).find(
        (entry) => entry.scope.agentId === "main" && entry.scope.sessionKey === host.sessionKey,
      )?.refresh;
      metadata.reject(new Error("Metadata unavailable"));
      if (mode === "retry") {
        await vi.dynamicImportSettled();
        await refreshChatCommands(host);
      } else {
        expect(refresh).toBeDefined();
        await refresh?.completed;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
        await refreshChatMetadata(host);
        await waitForFast(() =>
          expect(requestCalls(host.request, "chat.metadata")).toHaveLength(2),
        );
      }
    } else {
      metadata.resolve({ commands });
      await vi.dynamicImportSettled();
    }
    const skill = readChatSessionCommands(host)?.find(
      (command) => command.name === "agent_transcript",
    );
    expect(skill?.skillDisplayName).toBe(mode === "switched" ? undefined : "Agent Transcript");
    expect(requestCalls(host.request, "commands.list")).toHaveLength(mode === "retry" ? 1 : 0);
    expect(requestCalls(host.request, "models.list")).toHaveLength(1);
  },
);

it.each([
  "required",
  "unrestricted",
  "missing",
  "legacy",
  "retired",
  "invalidated",
  "superseded",
] as const)(
  "settles only current startup policy after opening the model picker (%s)",
  async (policy) => {
    const hello = gatewayHelloForMethods(["chat.startup", "chat.metadata", "models.list"]);
    if (policy !== "legacy") {
      hello.features = { ...hello.features, capabilities: ["chat-startup-commands-on-demand"] };
    }
    const history = createDeferred<unknown>();
    const catalog = createDeferred<unknown>();
    const startup = vi
      .fn()
      .mockReturnValueOnce(history.promise)
      .mockResolvedValue({
        messages: [],
        metadata: { requiredWorkerInferenceProfileId: "replacement" },
      });
    const scope = { agentId: "main", sessionKey: "agent:main:active" };
    const host = makeChatPageHost({
      sessionKey: scope.sessionKey,
      hello,
      requestHandlers: {
        "chat.startup": startup,
        "models.list": () => catalog.promise,
        "chat.metadata": { commands: [] },
      },
    });
    const client = host.client!;
    const currentHello = vi.spyOn(client, "hello", "get").mockReturnValue(hello);
    const published: (string | undefined)[] = [];
    const release = subscribeChatMetadata(client, scope, (update) => {
      if (update.type === "worker-profile") {
        published.push(update.profileId);
      }
    });
    onTestFinished(() => {
      release();
      retireChatMetadataRequests(host);
      currentHello.mockRestore();
      catalog.resolve({ models: [] });
      history.resolve({ messages: [] });
    });
    const opening = refreshPageChat(host, {
      startup: true,
      awaitHistory: true,
      deferBranches: true,
    });
    await waitForFast(() => expect(startup).toHaveBeenCalledTimes(1));
    expect(host.chatModelCatalog).toEqual([]);
    const picker = refreshChatModelCatalogOnDemand(host);
    const models = [{ id: "fresh", name: "Fresh", provider: "test" }];
    catalog.resolve({ models });
    await picker;
    expect(host.chatModelCatalog).toEqual(models);
    expect(published).toEqual([]);
    if (policy === "retired") {
      host.connectionEpoch += 1;
    } else if (policy === "invalidated") {
      invalidateChatMetadataStore(client, scope, undefined, "preserve");
    } else if (policy === "superseded") {
      beginChatMetadataPublication(client, scope).publishWorkerProfile("replacement");
    }
    const metadata =
      policy === "unrestricted"
        ? { swarmEnabled: false }
        : {
            requiredWorkerInferenceProfileId: "original",
            ...(policy === "legacy" ? { commands: [] } : {}),
          };
    history.resolve({ messages: [], ...(policy === "missing" ? {} : { metadata }) });
    await opening;
    const recovered = policy === "missing" || policy === "invalidated";
    if (recovered) {
      await waitForFast(() => expect(published).toEqual(["replacement"]));
    }
    const expected =
      recovered || policy === "superseded"
        ? "replacement"
        : policy === "unrestricted" || policy === "retired"
          ? undefined
          : "original";
    expect(published).toEqual(policy === "retired" ? [] : [expected]);
    expect(readChatRequiredWorkerInferenceProfileId(host)).toBe(expected);
    expect(startup).toHaveBeenCalledTimes(recovered ? 2 : 1);
    expect(requestCalls(host.request, "models.list")).toHaveLength(1);
    expect(requestCalls(host.request, "chat.metadata")).toHaveLength(policy === "missing" ? 1 : 0);
    expect(requestCalls(host.request, "commands.list")).toHaveLength(0);
  },
);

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
