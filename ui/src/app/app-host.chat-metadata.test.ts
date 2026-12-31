/* @vitest-environment jsdom */

import assert from "node:assert/strict";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ModelAuthStatusResult, ModelCatalogResult } from "../api/types.ts";
import { invalidateChatMetadataStore } from "../lib/chat/chat-metadata-cache.ts";
import {
  peekChatMetadata,
  beginChatMetadataPublication,
  subscribeChatMetadata,
} from "../lib/chat/chat-metadata-store.ts";
import { loadModelAuthStatus } from "../lib/model-auth.ts";
import { isModelCatalogRetired } from "../lib/model-catalog-cache.ts";
import { ModelCatalogReader } from "../lib/model-catalog-reader.ts";
import {
  loadModelCatalog,
  peekModelCatalog,
  readAgentModelCatalog,
  subscribeModelCatalogChanges,
} from "../lib/model-catalog-store.ts";
import { makeChatHost } from "../pages/chat/chat-host.test-support.ts";
import type { ChatPageHost } from "../pages/chat/chat-state-host.ts";
import {
  applySelectedChatAgent,
  refreshChatMetadata,
  retireChatMetadataRequests,
} from "../pages/chat/chat-state-refresh.ts";
import { gatewayEventFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { createShellOwner } from "./app-host-solid.test-support.ts";
import { createShellConfigFixture } from "./app-host.test-support.ts";
import type { ApplicationContext, ApplicationGateway } from "./context.ts";
import { createGatewayStoreTestStore } from "./gateway-store.test-support.ts";

type ChatMetadataShell = HTMLElement & {
  runtime: { context: ApplicationContext };
  handleGatewayEvent: (event: { event: string; payload?: unknown }) => void;
};

const cleanups: (() => void)[] = [];
function connectedGateway() {
  const harness = createGatewayStoreTestStore();
  harness.gateway.start();
  harness.current().testOptions.onHello?.(gatewayHelloForMethods([]));
  const client = harness.gateway.snapshot.client;
  assert.ok(client);
  cleanups.push(() => harness.gateway.stop());
  return {
    ...harness,
    client,
    emit: (event: string, payload: unknown = {}) =>
      harness.current().testOptions.onEvent?.({ type: "event", event, payload }),
  };
}

function metadataShell(gateway: ApplicationGateway) {
  const shell = createShellOwner() as unknown as ChatMetadataShell;
  shell.runtime = { context: { gateway } as unknown as ApplicationContext };
  return shell;
}

function listenShell(gateway: ApplicationGateway, shell = metadataShell(gateway)) {
  cleanups.push(gateway.subscribeEvents((event) => shell.handleGatewayEvent(event)));
}

function metadataCalls(
  request: { mock: { calls: readonly (readonly unknown[])[] } },
  method: string,
) {
  return request.mock.calls.filter(([called]) => called === method);
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup();
  }
  vi.useRealTimers();
});

it("retains metadata through UI config changes and refreshes on catalog changes or close", async () => {
  vi.useFakeTimers();
  const { gateway, current, client, emit } = connectedGateway();
  const request = current().request.mockImplementation(async (method) =>
    method === "models.authStatus" ? { ts: Date.now(), providers: [] } : { models: [] },
  );
  const shell = createShellOwner() as unknown as ChatMetadataShell;
  shell.runtime = {
    context: {
      config: createShellConfigFixture(),
      gateway,
      runtimeConfig: {
        state: { configFormDirty: false },
        refreshDisplay: vi.fn(async () => null),
      },
    } as unknown as ApplicationContext,
  };
  listenShell(gateway, shell);
  const changed = vi.fn();
  cleanups.push(subscribeModelCatalogChanges(gateway, changed));
  const read = () =>
    Promise.all([
      loadModelAuthStatus(client, { agentId: "main" }),
      loadModelCatalog(client, { agentId: "main" }),
    ]);
  await read();
  request.mockClear();
  for (let index = 0; index < 50; index++) {
    beginChatMetadataPublication(client, { agentId: "main" }).publish({ commands: [] });
    emit("chat.metadata.changed", {
      modelCatalogChanged: false,
      authChanged: false,
      commandsChanged: false,
    });
    expect(peekChatMetadata(client, { agentId: "main" })).toEqual({ commands: [] });
    await read();
  }
  expect.soft(metadataCalls(request, "models.authStatus")).toHaveLength(0);
  expect.soft(metadataCalls(request, "models.list")).toHaveLength(0);
  expect.soft(changed).not.toHaveBeenCalled();
  emit("chat.metadata.changed", { modelCatalogChanged: true, authChanged: false });
  await read();
  await read();
  expect(metadataCalls(request, "models.authStatus")).toHaveLength(0);
  expect(metadataCalls(request, "models.list")).toHaveLength(1);
  expect(changed).toHaveBeenCalledOnce();
  for (const event of ["config.changed", "chat.metadata.changed"]) {
    request.mockClear();
    changed.mockClear();
    emit(event, {});
    await read();
    await read();
    expect(metadataCalls(request, "models.authStatus")).toHaveLength(
      event === "chat.metadata.changed" ? 1 : 0,
    );
    expect(metadataCalls(request, "models.list")).toHaveLength(
      event === "chat.metadata.changed" ? 1 : 0,
    );
    expect(changed).toHaveBeenCalledTimes(event === "chat.metadata.changed" ? 1 : 0);
  }
  beginChatMetadataPublication(client, { agentId: "main" }).publish({ commands: [], models: [] });
  emit("config.changed");
  expect(peekChatMetadata(client, { agentId: "main" })).toEqual({ commands: [] });
  beginChatMetadataPublication(client, { agentId: "main" }).publish({ commands: [], models: [] });
  current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
  expect(peekChatMetadata(client, { agentId: "main" })).toBeUndefined();
});

it("reuses unrelated agent catalogs and auth across a minute of scoped publications", async () => {
  vi.useFakeTimers();
  const { gateway, current, client, emit } = connectedGateway();
  let revision = 0;
  const request = current().request.mockImplementation(async (method) =>
    method === "models.authStatus"
      ? { ts: revision, providers: [] }
      : { models: [{ id: `model-${revision}`, name: "Catalog model", provider: "fixture" }] },
  );
  listenShell(gateway);
  const scopes = ["writer", "reader"].flatMap((agentId) => [
    { agentId },
    { agentId, sessionKey: `agent:${agentId}:chat` },
  ]);
  const read = () => Promise.all(scopes.map((scope) => loadModelCatalog(client, scope)));
  const readAuth = () =>
    Promise.all(
      ["writer", "reader"].flatMap((agentId) =>
        [false, true].map((refreshUsage) => loadModelAuthStatus(client, { agentId, refreshUsage })),
      ),
    );
  await Promise.all([read(), readAuth()]);
  request.mockClear();
  for (revision = 1; revision <= 60; revision++) {
    emit("chat.metadata.changed", {
      agentId: "writer",
      modelCatalogChanged: true,
      authChanged: true,
      commandsChanged: false,
    });
    const [catalogs, auth] = await Promise.all([read(), readAuth()]);
    expect(catalogs.map((catalog) => catalog.models[0]?.id)).toEqual([
      `model-${revision}`,
      `model-${revision}`,
      "model-0",
      "model-0",
    ]);
    expect(auth.map((result) => result.ts)).toEqual([revision, revision, 0, 0]);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(metadataCalls(request, "models.list")).toHaveLength(120);
  expect(metadataCalls(request, "models.authStatus")).toHaveLength(120);
  emit("chat.metadata.changed", {
    modelCatalogChanged: true,
    authChanged: true,
    commandsChanged: false,
  });
  expect((await read()).map((catalog) => catalog.models[0]?.id)).toEqual(
    Array.from({ length: 4 }, () => "model-61"),
  );
  expect(metadataCalls(request, "models.list")).toHaveLength(124);
  expect((await readAuth()).map((result) => result.ts)).toEqual([61, 61, 61, 61]);
  expect(metadataCalls(request, "models.authStatus")).toHaveLength(124);
});

it("settles discovery receipts without refetching unchanged warm catalogs", async () => {
  const { gateway, current, client, emit } = connectedGateway();
  let discovering = true;
  let modelId = "initial";
  const request = current().request.mockImplementation(async (_method, params) => ({
    models: [{ id: modelId, name: "Catalog model", provider: "fixture" }],
    ...(discovering && asNullableRecord(params)?.sessionKey === "agent:main:pending"
      ? { pendingProviders: ["fixture"] }
      : {}),
  }));
  listenShell(gateway);
  const scopes = [
    { agentId: "main" },
    { agentId: "main", sessionKey: "agent:main:warm" },
    { agentId: "main", sessionKey: "agent:main:pending" },
  ];
  const read = () => Promise.all(scopes.map((scope) => loadModelCatalog(client, scope)));
  const publish = (modelCatalogChanged: boolean) =>
    emit("chat.metadata.changed", {
      modelCatalogChanged,
      ...(!modelCatalogChanged ? { modelCatalogStatusChanged: true } : {}),
      authChanged: false,
      commandsChanged: false,
    });
  expect((await read())[2]?.pendingProviders).toEqual(["fixture"]);
  for (const scope of scopes) {
    beginChatMetadataPublication(client, scope).publish({ commands: [] });
  }
  request.mockClear();
  discovering = false;
  publish(false);
  expect((await read()).map((catalog) => catalog.pendingProviders)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  expect(metadataCalls(request, "models.list")).toHaveLength(1);
  publish(false);
  await read();
  expect(metadataCalls(request, "models.list")).toHaveLength(1);
  expect(scopes.map((scope) => peekChatMetadata(client, scope))).toEqual(
    scopes.map(() => ({ commands: [] })),
  );
  emit("chat.metadata.changed", {
    modelCatalogChanged: false,
    modelCatalogStatusChanged: true,
    authChanged: false,
  });
  expect(scopes.map((scope) => peekChatMetadata(client, scope))).toEqual(
    scopes.map(() => undefined),
  );
  await read();
  expect(metadataCalls(request, "models.list")).toHaveLength(1);
  modelId = "changed";
  publish(true);
  expect((await read()).map((catalog) => catalog.models[0]?.id)).toEqual([
    "changed",
    "changed",
    "changed",
  ]);
  expect(metadataCalls(request, "models.list")).toHaveLength(4);
});

it("withdraws only the moved agent's picker and rejects stale replies", async () => {
  const { gateway, current, client, emit } = connectedGateway();
  listenShell(gateway);
  const result = { models: [{ id: "saved", name: "Saved", provider: "example" }] };
  const wire = createDeferred<ModelCatalogResult>();
  const request = current().request.mockResolvedValue(result);
  const moved = { agentId: "writer" };
  const kept = { agentId: "reader" };
  const session = { sessionKey: "agent:reader:main" };
  await Promise.all([moved, kept, session].map((scope) => loadModelCatalog(client, scope)));
  request.mockReturnValueOnce(wire.promise);
  const loading = loadModelCatalog(client, { ...moved, includeDetails: true }).catch(() => null);
  emit("chat.metadata.changed", {
    ...moved,
    modelSelectionChanged: true,
    modelCatalogChanged: true,
    commandsChanged: false,
  });
  wire.resolve(result);
  expect(await loading).toBeNull();
  expect(peekModelCatalog(client, moved, { allowStale: true })).toBeUndefined();
  expect(peekModelCatalog(client, kept)).toEqual(result);
  expect.soft(peekModelCatalog(client, session)).toEqual(result);
  expect.soft(isModelCatalogRetired(client, { agentId: "other" })).toBe(false);
  await loadModelCatalog(client, { agentId: "other" });
  expect.soft(isModelCatalogRetired(client, moved)).toBe(true);
  const movedChat = { ...moved, sessionKey: "agent:writer:main" };
  await loadModelCatalog(client, movedChat);
  expect(isModelCatalogRetired(client, movedChat)).toBe(false);
  const defaults = () => readAgentModelCatalog(client, moved.agentId);
  expect.soft(defaults()).toMatchObject({ retired: true, hasSnapshot: false });
  request.mockResolvedValueOnce({ models: [], refreshFailed: true });
  await expect(loadModelCatalog(client, moved)).rejects.toThrow("Models unavailable");
  expect.soft(defaults()).toMatchObject({ retired: true, hasSnapshot: false });
  await loadModelCatalog(client, moved);
  expect(defaults()).toMatchObject({ ...result, retired: false, hasSnapshot: true });
});

it("accepts usable partial results on reconnect but not after an explicit reset", async () => {
  const { gateway, current, client, emit } = connectedGateway();
  listenShell(gateway);
  const scope = { agentId: "writer" };
  const result = { models: [{ id: "available", name: "Available", provider: "example" }] };
  const request = current().request.mockResolvedValue(result);
  await loadModelCatalog(client, scope);
  current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
  current().testOptions.onHello?.(gatewayHelloForMethods([]));
  expect(gateway.snapshot.client).toBe(client);
  const partial = { ...result, refreshFailed: true };
  request.mockResolvedValue(partial);
  await expect(loadModelCatalog(client, scope)).resolves.toEqual(partial);
  expect(readAgentModelCatalog(client, scope.agentId)).toMatchObject({
    ...partial,
    retired: false,
  });
  emit("chat.metadata.changed", { modelSelectionChanged: true });
  await expect(loadModelCatalog(client, scope)).rejects.toThrow("Models unavailable");
  expect(readAgentModelCatalog(client, scope.agentId)).toMatchObject({ models: [], retired: true });
  const chat = { ...scope, sessionKey: "agent:writer:main" };
  request.mockResolvedValueOnce(result);
  await loadModelCatalog(client, scope);
  expect.soft(isModelCatalogRetired(client, chat)).toBe(true);
  await expect.soft(loadModelCatalog(client, chat)).rejects.toThrow("Models unavailable");
  current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
  current().testOptions.onHello?.(gatewayHelloForMethods([]));
  await expect(loadModelCatalog(client, scope)).resolves.toEqual(partial);
  await expect(loadModelCatalog(client, chat)).rejects.toThrow("Models unavailable");
  request.mockResolvedValueOnce(result);
  await expect(loadModelCatalog(client, chat)).resolves.toEqual(result);
});

it.each([false, true])(
  "withdraws matching active chats (commands changed: %s)",
  (commandsChanged) => {
    const { gateway, client, emit } = connectedGateway();
    listenShell(gateway);
    const withdrawn: string[] = [];
    for (const sessionKey of ["main", "agent:writer:main", "agent:reader:main"]) {
      cleanups.push(
        subscribeChatMetadata(client, { sessionKey }, (update) => {
          if (update.type === "invalidated" && update.retireCatalog) {
            withdrawn.push(sessionKey);
          }
        }),
      );
    }
    emit("chat.metadata.changed", {
      agentId: "writer",
      modelCatalogChanged: true,
      modelSelectionChanged: true,
      commandsChanged,
    });
    expect(withdrawn).toEqual(["main", "agent:writer:main"]);
  },
);

it("preserves withdrawal for implicit reads and through a same-client reconnect", async () => {
  const { gateway, current, client, emit } = connectedGateway();
  listenShell(gateway);
  const result = { models: [{ id: "current", name: "Current", provider: "example" }] };
  const request = current().request.mockResolvedValue(result);
  const writer = { agentId: "writer" };
  const implicit = { sessionKey: "main" };
  await loadModelCatalog(client, implicit);
  emit("chat.metadata.changed", {
    ...writer,
    modelSelectionChanged: true,
    modelCatalogChanged: true,
    commandsChanged: false,
  });
  expect.soft(isModelCatalogRetired(client, implicit)).toBe(true);
  request.mockResolvedValueOnce({ models: [], refreshFailed: true });
  await expect(loadModelCatalog(client, implicit)).rejects.toThrow("Models unavailable");
  expect.soft(peekModelCatalog(client, implicit, { allowStale: true })).toBeUndefined();
  await loadModelCatalog(client, implicit);
  expect(isModelCatalogRetired(client, implicit)).toBe(false);
  current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
  current().testOptions.onHello?.(gatewayHelloForMethods([]));
  expect(gateway.snapshot.client).toBe(client);
  expect(peekModelCatalog(client, implicit)).toBeUndefined();
  await loadModelCatalog(client, { agentId: "reader" });
  expect.soft(isModelCatalogRetired(client, writer)).toBe(true);
  expect.soft(isModelCatalogRetired(client, {})).toBe(true);
  await loadModelCatalog(client, writer);
  expect(isModelCatalogRetired(client, writer)).toBe(false);
  current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
  current().testOptions.onHello?.(gatewayHelloForMethods([]));
  const partial = { ...result, refreshFailed: true };
  request.mockResolvedValue(partial);
  await expect(loadModelCatalog(client, writer)).resolves.toEqual(partial);
  await expect(loadModelCatalog(client, { sessionKey: "agent:writer:main" })).rejects.toThrow(
    "Models unavailable",
  );
});

it("keeps a pending agent catalog read when another agent publishes changes", async () => {
  const { gateway, current, client, emit } = connectedGateway();
  const wire = createDeferred<ModelCatalogResult>();
  const catalog = { models: [{ id: "model", name: "Catalog model", provider: "fixture" }] };
  const request = current().request.mockReturnValue(wire.promise);
  listenShell(gateway);
  const scope = { agentId: "alpha" };
  const reader = new ModelCatalogReader(() => {});
  reader.bind(gateway, scope);
  const pending = reader.read();
  try {
    emit("chat.metadata.changed", {
      agentId: "bravo",
      modelCatalogChanged: true,
      commandsChanged: false,
    });
    expect(metadataCalls(request, "models.list")).toHaveLength(1);
    wire.resolve(catalog);
    expect(await pending).toEqual(catalog);
    for (const payload of [
      { agentId: "alpha", modelCatalogChanged: true },
      { modelCatalogChanged: true },
      { agentId: "bravo", modelSelectionChanged: true },
    ]) {
      request.mockClear();
      emit("chat.metadata.changed", payload);
      expect(await loadModelCatalog(client, scope)).toEqual(catalog);
      expect(metadataCalls(request, "models.list")).toHaveLength(1);
    }
  } finally {
    wire.resolve(catalog);
    await pending;
    reader.clear();
    gateway.stop();
  }
});

it("updates service-tier hints without rereading unchanged session facts", async () => {
  const { gateway, current, client } = connectedGateway();
  const observations = [{ requestedTier: "priority", responseTier: "default" }];
  let fallback = false;
  const request = current().request.mockImplementation(async (method) =>
    method === "models.list"
      ? {
          models: [
            {
              id: "model",
              name: "Model",
              provider: "fixture",
              serviceTierObservations: fallback ? observations : [],
            },
          ],
          sessionModelRevision: "same-selection",
        }
      : { commands: [] },
  );
  const state = makeChatHost({ client }) as ChatPageHost;
  state.sessionKey = "agent:main:current";
  const shell = metadataShell(gateway);
  try {
    await refreshChatMetadata(state);
    request.mockClear();
    for (fallback of [true, false]) {
      shell.handleGatewayEvent({
        event: "chat.metadata.changed",
        payload: {
          agentId: "main",
          modelCatalogChanged: true,
          authChanged: false,
          commandsChanged: false,
        },
      });
      await refreshChatMetadata(state);
      expect(state.chatModelCatalog[0]?.serviceTierObservations).toEqual(
        fallback ? observations : [],
      );
    }
    expect(metadataCalls(request, "models.list")).toHaveLength(2);
    expect(metadataCalls(request, "chat.metadata")).toHaveLength(0);
    expect(metadataCalls(request, "sessions.describe")).toHaveLength(0);
  } finally {
    retireChatMetadataRequests(state);
    gateway.stop();
  }
});

it.each([
  { event: "chat.metadata.changed", payload: { modelCatalogChanged: true }, clearsChoices: false },
  { event: "chat.metadata.changed", payload: { modelSelectionChanged: true }, clearsChoices: true },
])(
  "refreshes the retained pane without changing conversation state ($event, clears: $clearsChoices)",
  async ({ event, payload, clearsChoices }) => {
    const model = { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", provider: "openai" };
    const catalogRequest = vi.fn(async (): Promise<ModelCatalogResult> => ({
      models: [{ ...model, available: false, unavailableReason: "missing-auth" }],
    }));
    const request = vi.fn((method: string) =>
      method === "models.list" ? catalogRequest() : Promise.resolve({ commands: [] }),
    );
    const client = { request } as unknown as GatewayBrowserClient;
    const state = makeChatHost({
      client,
      connectionEpoch: 1,
      sessionKey: "agent:main:current",
      chatMessage: "Keep this draft",
      chatError: "No route-compatible authentication source is configured",
    }) as ChatPageHost;
    const invalidateSessions = vi.spyOn(state.sessions, "invalidate").mockImplementation(() => {});
    const messages = state.chatMessages;
    const queue = state.chatQueue;
    const shell = createShellOwner() as unknown as ChatMetadataShell;
    shell.runtime = {
      context: {
        config: createShellConfigFixture(),
        gateway: { snapshot: { client, phase: "connected" } },
        agents: { state: { agentsList: null }, refreshList: vi.fn(async () => null) },
        agentSelection: { state: { selectedId: "main" } },
        runtimeConfig: {
          state: { configFormDirty: false, configSnapshot: null },
          ensureDisplayLoaded: vi.fn(async () => null),
          refreshDisplay: vi.fn(async () => null),
        },
      } as unknown as ApplicationContext,
    };
    try {
      await refreshChatMetadata(state);
      expect(state.chatModelCatalog[0]?.available).toBe(false);
      const pending = createDeferred<{
        models: typeof state.chatModelCatalog;
      }>();
      catalogRequest.mockImplementationOnce(() => pending.promise);
      shell.handleGatewayEvent({ event, payload });
      expect(state.chatModelCatalog[0]?.available).toBe(clearsChoices ? undefined : false);
      pending.resolve({
        models: [{ ...model, available: true }],
      });
      await vi.waitFor(() => expect(state.chatModelCatalog[0]?.available).toBe(true));
      expect(state.chatMessage).toBe("Keep this draft");
      expect(state.chatError).toBe("No route-compatible authentication source is configured");
      expect(state.chatMessages).toBe(messages);
      expect(state.chatQueue).toBe(queue);
      expect(state.chatRunId).toBeNull();
      expect(invalidateSessions).not.toHaveBeenCalled();
    } finally {
      retireChatMetadataRequests(state);
    }
  },
);

it.each([
  { kind: "auth", transition: "same-client identity" },
  { kind: "catalog", transition: "same-client reconnect" },
  { kind: "catalog", transition: "same-client identity" },
])("retires shared $kind reads through $transition", async ({ kind, transition }) => {
  vi.useFakeTimers();
  const staleResult = kind === "auth" ? { ts: 1, providers: [] } : { models: [] };
  const freshResult =
    kind === "auth"
      ? { ts: 2, providers: [] }
      : { models: [{ id: "fresh", name: "Fresh", provider: "test" }] };
  const stale = createDeferred<ModelAuthStatusResult | ModelCatalogResult>();
  const fresh = createDeferred<ModelAuthStatusResult | ModelCatalogResult>();
  const { gateway, current } = createGatewayStoreTestStore();
  gateway.start();
  const hello = {
    ...gatewayHelloForMethods([]),
    snapshot: {
      presence: [{ ts: 0, instanceId: current().instanceId, user: { id: "original" } }],
    },
  };
  current().testOptions.onHello?.(hello);
  const request = current()
    .request.mockImplementationOnce(() => stale.promise)
    .mockImplementation(() => fresh.promise);
  const client = gateway.snapshot.client;
  assert.ok(client);
  const read = () =>
    kind === "auth"
      ? loadModelAuthStatus(client, { agentId: "main" })
      : loadModelCatalog(client, { agentId: "main" });
  const before = read().catch((error: unknown) => error);
  if (transition === "same-client reconnect") {
    current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
    current().testOptions.onHello?.({ ...hello });
  } else {
    current().testOptions.onEvent?.(
      gatewayEventFrame("presence", {
        reset: true,
        version: 1,
        keys: ["self"],
        presence: [{ ts: 1, instanceId: current().instanceId, user: { id: "replacement" } }],
      }),
    );
  }
  const replacement = read();
  stale.resolve(staleResult);
  if (kind === "catalog") {
    expect(await before).toHaveProperty("name", "AbortError");
  } else {
    expect(await before).toEqual(staleResult);
  }
  const follower = read();
  fresh.resolve(freshResult);

  expect(await Promise.all([replacement, follower])).toEqual([freshResult, freshResult]);
  expect(request).toHaveBeenCalledTimes(2);
  gateway.stop();
});

it("rebinds global chat metadata immediately on agent selection and follows later invalidation", async () => {
  const model = { id: "model", name: "Model", provider: "openai" };
  let ready = false;
  const request = vi.fn(async (_method: string, params?: { agentId?: string }) => ({
    commands: [],
    models: [{ ...model, available: params?.agentId === "main" && ready }],
  }));
  const client = { request } as unknown as GatewayBrowserClient;
  const state = makeChatHost({ client }) as ChatPageHost;
  state.sessionKey = "global";
  state.assistantAgentId = "work";
  state.loadAssistantIdentity = vi.fn(async () => undefined);
  state.chatMessage = "Keep this draft";
  state.chatError = "Keep this error";
  const messages = state.chatMessages;
  try {
    await refreshChatMetadata(state);
    expect(state.chatModelCatalog[0]?.available).toBe(false);
    applySelectedChatAgent(state, "main");
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("chat.metadata", {
        agentId: "main",
        includeModels: false,
      }),
    );
    await vi.waitFor(() => expect(state.chatModelsLoading).toBe(false));
    ready = true;
    invalidateChatMetadataStore(client);
    await vi.waitFor(() => expect(state.chatModelCatalog[0]?.available).toBe(true));
    expect(metadataCalls(request, "chat.metadata")).toHaveLength(3);
    expect(state.chatMessage).toBe("Keep this draft");
    expect(state.chatError).toBe("Keep this error");
    expect(state.chatMessages).toBe(messages);
  } finally {
    retireChatMetadataRequests(state);
  }
});

describe("session command metadata events", () => {
  const reason = "command-metadata";
  it.each([
    { key: "global", eventKey: "global", otherKey: "global", agentId: "work" },
    { key: "main", eventKey: "agent:work:main", otherKey: "agent:other:main", agentId: "work" },
  ])(
    "refreshes only the matching $agentId/$key scope",
    async ({ key, eventKey, otherKey, agentId }) => {
      vi.useFakeTimers();
      const request = vi.fn().mockResolvedValue({
        commands: [],
        models: [],
        sessionModelRevision: "initial-selection",
      });
      const client = { request } as unknown as GatewayBrowserClient;
      const hello = {
        ...gatewayHelloForMethods([]),
        snapshot: {
          sessionDefaults: {
            defaultAgentId: "main",
            mainKey: "main",
            mainSessionKey: "agent:main:main",
          },
        },
      };
      const states = [
        { sessionKey: key, agentId },
        { sessionKey: otherKey, agentId: "other" },
        { sessionKey: "agent:work:unrelated", agentId: "work" },
      ].map((scope) => {
        const state = makeChatHost({ client }) as ChatPageHost;
        state.hello = hello;
        state.sessionKey = scope.sessionKey;
        state.assistantAgentId = scope.agentId;
        return state;
      });
      const invalidations = states.map((state) =>
        vi.spyOn(state.sessions, "invalidate").mockImplementation(() => {}),
      );
      const selected = states[0];
      assert.ok(selected);
      const shell = createShellOwner() as unknown as ChatMetadataShell;
      shell.runtime = {
        context: {
          config: createShellConfigFixture(),
          gateway: { snapshot: { client, hello, phase: "connected" } },
          agents: { state: { agentsList: null } },
          sessions: selected.sessions,
        } as unknown as ApplicationContext,
      };
      try {
        await Promise.all(states.map((state) => refreshChatMetadata(state)));
        const before = metadataCalls(request, "chat.metadata").length;
        const catalogsBefore = metadataCalls(request, "models.list").length;
        for (const payload of [
          { key: "agent:work:not-open", agentId: "work", reason },
          { key: eventKey, agentId, reason: "message" },
        ]) {
          shell.handleGatewayEvent({ event: "sessions.changed", payload });
          await vi.advanceTimersByTimeAsync(0);
          if (payload.key === "agent:work:not-open") {
            for (const state of states) {
              expect(
                peekModelCatalog(client, {
                  agentId: state.assistantAgentId ?? undefined,
                  sessionKey: state.sessionKey,
                })?.models,
              ).toEqual([]);
            }
          }
        }
        expect(metadataCalls(request, "chat.metadata")).toHaveLength(before);
        expect(metadataCalls(request, "models.list")).toHaveLength(catalogsBefore);
        shell.handleGatewayEvent({
          event: "sessions.changed",
          payload: { key: eventKey, agentId, reason },
        });
        await vi.advanceTimersByTimeAsync(2_500);
        await vi.waitFor(() =>
          expect(metadataCalls(request, "chat.metadata")).toHaveLength(before),
        );
        expect(metadataCalls(request, "models.list")).toHaveLength(catalogsBefore + 1);
        for (const invalidate of invalidations) {
          expect(invalidate).not.toHaveBeenCalled();
        }
      } finally {
        states.forEach((state) => retireChatMetadataRequests(state));
      }
    },
  );
});
