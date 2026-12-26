/* @vitest-environment jsdom */

import { createComponent, createMemo } from "solid-js";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { UsersListModelAccountsResult } from "../../../../packages/gateway-protocol/src/index.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow, ModelCatalogResult } from "../../api/types.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { createGatewayStoreTestStore } from "../../app/gateway-store.test-support.ts";
import {
  invalidateChatMetadataForSessionEvent,
  invalidateChatMetadataStore,
} from "../../lib/chat/chat-metadata-cache.ts";
import {
  beginChatMetadataPublication,
  subscribeChatMetadata,
} from "../../lib/chat/chat-metadata-store.ts";
import { resolveChatModelSelectState } from "../../lib/chat/model-select-state.ts";
import {
  beginModelCatalogRead,
  invalidateModelCatalogCache,
  modelCatalogEventInvalidation,
  publishModelCatalogResult,
} from "../../lib/model-catalog-cache.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { installModelPickerLayout } from "../../test-helpers/model-picker-layout.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { startModelProvidersData } from "../model-providers/load.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { renderPaneModelControl } from "./chat-pane-model-control.test-support.ts";
import { ChatPaneModelControl } from "./chat-pane-model-control.tsx";
import { renderControls } from "./chat-pane-session-controls.test-support.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  applyChatModelCatalogSnapshot,
  refreshChatMetadata,
  refreshChatModelCatalogOnDemand,
  refreshPageChat,
  retireChatMetadataRequests,
} from "./chat-state-refresh.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { cacheChatSessionSnapshot } from "./session-message-cache.ts";

beforeEach(installModelPickerLayout);

function seedCatalog(
  client: Parameters<typeof beginModelCatalogRead>[0],
  sessionKey: string,
  catalog: ModelCatalogResult,
) {
  const scope = { agentId: "main", sessionKey };
  expect(publishModelCatalogResult(beginModelCatalogRead(client, scope), scope, catalog)).toBe(
    true,
  );
  return scope;
}

const menuReady = (container: HTMLElement) =>
  waitForSolid(() =>
    expect(container.querySelector(".chat-controls__model-menu[aria-label]")).not.toBeNull(),
  );

function composerControls(state: ChatPageHost) {
  return renderControls(state, {
    selectedSession: selectedChatSessionRow(state),
  }).composerControls;
}

function mountPicker(state: ChatPageHost, manualRefresh = false, cleanup?: () => void) {
  const container = document.body.appendChild(document.createElement("div"));
  const view = mountSolid(
    () => {
      const model = createMemo(() => ({
        ...composerControls(state).model,
        ...(manualRefresh ? { onModelPickerOpen: undefined } : {}),
      }));
      return createComponent(ChatPaneModelControl, {
        get model() {
          return model();
        },
      });
    },
    { container },
  );
  onTestFinished(() => {
    view.unmount();
    container.remove();
    cleanup?.();
    retireChatMetadataRequests(state);
    state.sessions.dispose();
  });
  return container;
}

describe("chat pane composer controls", () => {
  const cachedModel = { id: "cached-model", name: "Cached Model", provider: "openai" };
  const cachedModels = [cachedModel];
  const freshModel = { id: "fresh-model", name: "Fresh Model", provider: "openai" };
  function saveSnapshot(state: ChatPageHost) {
    const scope = { sessionKey: state.sessionKey };
    const composer = cachedModel;
    const content = { messages: [], pagination: { hasMore: false }, sessionId: "s", composer };
    cacheChatSessionSnapshot(state.chatMessagesBySession, state, scope, content);
  }

  it("uses the current row's name, not its choices, before a scoped catalog arrives", async () => {
    const htmlStyle = document.documentElement.style.cssText;
    const { state } = createRefreshChatPane(createTestGatewayClient(makeRequestMock({})));
    onTestFinished(() => {
      state.sessions.dispose();
      document.documentElement.style.cssText = htmlStyle;
    });
    state.chatModelCatalogInitialized = false;
    state.chatModelsLoading = true;
    const selectedSession: GatewaySessionRow = {
      key: state.sessionKey,
      kind: "direct",
      updatedAt: 1,
      modelProvider: "fixture",
      model: "s-42",
      modelDisplayName: "Orchard Chat",
      modelOverrideSource: "user",
    };
    const container = document.createElement("div");
    const present = (cachedSessionStatePending: boolean, open = false) =>
      renderPaneModelControl(
        renderControls(state, { selectedSession, cachedSessionStatePending }).composerControls,
        container,
        open,
      );
    const label = () =>
      container.querySelector("[data-chat-model-select] .chat-controls__inline-select-label")
        ?.textContent;
    present(true);
    await waitForSolid(() => expect(label()).toBe("Default model"));
    present(false);
    await waitForSolid(() => expect(label()).toBe("Orchard Chat"));
    saveSnapshot(state);
    present(false);
    await waitForSolid(() => expect(label()).toBe("Orchard Chat"));
    selectedSession.modelDisplayName = undefined;
    present(false);
    await waitForSolid(() => expect(label()).toContain("fixture/s-42"));
    state.chatModelCatalogRetired = true;
    present(false);
    await waitForSolid(() => expect(label()).toBe("Default model"));
    state.chatModelCatalogRetired = false;
    present(false, true);
    await menuReady(container);
    expect(container.querySelector('[data-chat-model-option="fixture/s-42"]')).toBeNull();
  });

  it.each(["none", "same", "other"] as const)(
    "defers cold or invalidated chat model reads (cached=%s)",
    async (cached) => {
      const auth = { ts: 1, providers: [] };
      const request = makeRequestMock({
        "models.list": { models: [freshModel] },
        "models.authStatus": auth,
        "chat.metadata": { commands: [] },
      });
      const client = createTestGatewayClient(request);
      const { state } = createRefreshChatPane(client);
      onTestFinished(() => {
        retireChatMetadataRequests(state);
        state.sessions.dispose();
      });
      state.sessionKey = "main";
      state.sessionsResult = createSessionsListResult({ model: cachedModel.id });
      const scope =
        cached === "none"
          ? null
          : seedCatalog(client, cached === "same" ? state.sessionKey : "other", {
              models: cachedModels,
            });
      await refreshChatMetadata(state, { startup: true });
      if (scope) {
        invalidateChatMetadataStore(client, scope);
      }
      await refreshChatMetadata(state);
      expect(requestCalls(request, "models.list")).toHaveLength(0);
      expect(state.chatModelCatalog).toEqual(cached === "same" ? cachedModels : []);
      if (cached === "other") {
        expect(state.chatModelCatalogInitialized).toBe(false);
      }
      expect(requestCalls(request, "models.authStatus")).toHaveLength(0);
      const { model } = composerControls(state);
      const picker = Promise.all([model.onModelPickerOpen?.(), model.onModelPickerOpen?.()]);
      const settings = startModelProvidersData(client, { agentId: "main" });
      await Promise.all([picker, settings.auth, settings.catalog]);
      expect(requestCalls(request, "models.list")).toHaveLength(2);
      expect(requestCalls(request, "models.authStatus")).toHaveLength(1);
      expect(state.chatModelCatalog).toEqual([freshModel]);
      await waitForFast(() => expect(state.modelAuthStatusResult).toEqual(auth));
    },
  );

  it("opens a saved selection to demand its catalog", async () => {
    const deferredCatalog = createDeferred<ModelCatalogResult>();
    const request = makeRequestMock({
      "models.list": () => deferredCatalog.promise,
      "models.authStatus": { ts: 1, providers: [] },
    });
    const { state } = createRefreshChatPane(createTestGatewayClient(request));
    saveSnapshot(state);
    const container = mountPicker(state);
    const trigger = container.querySelector<HTMLElement>("[data-chat-model-select]");
    expect(trigger?.textContent).toContain(cachedModel.name);
    expect(trigger?.getAttribute("aria-disabled")).toBe("false");
    trigger?.click();
    await waitForFast(() => expect(requestCalls(request, "models.list")).toHaveLength(1));
    expect(container.querySelector('[data-chat-model-option="openai/cached-model"]')).toBeNull();
    expect(requestCalls(request, "sessions.patch")).toHaveLength(0);
    deferredCatalog.resolve({ models: [freshModel] });
    await waitForSolid(() =>
      expect(
        container.querySelector('[data-chat-model-option="openai/fresh-model"]'),
      ).not.toBeNull(),
    );
  });

  it("shares a pending picker catalog when session facts change before reopening", async () => {
    const htmlStyle = document.documentElement.style.cssText;
    const replacement = createDeferred<ModelCatalogResult>();
    const request = makeRequestMock({ "models.list": () => replacement.promise });
    const client = createTestGatewayClient(request);
    const { state } = createRefreshChatPane(client);
    state.sessionKey = "agent:main:main";
    const scope = seedCatalog(client, state.sessionKey, {
      models: cachedModels,
      sessionModelRevision: "selection-a",
    });
    const pending: Promise<void>[] = [];
    try {
      await refreshChatModelCatalogOnDemand(state);
      invalidateModelCatalogCache(client, scope);
      pending.push(refreshChatModelCatalogOnDemand(state));
      expect(requestCalls(request, "models.list")).toHaveLength(1);

      invalidateChatMetadataForSessionEvent(
        client,
        {
          sessionKey: state.sessionKey,
          agentId: "main",
          reason: "patch",
          session: { key: state.sessionKey, sessionModelRevision: "selection-b" },
        },
        {},
      );
      pending.push(refreshChatModelCatalogOnDemand(state));
      expect(requestCalls(request, "models.list")).toHaveLength(1);

      replacement.resolve({ models: cachedModels, sessionModelRevision: "selection-b" });
      await Promise.all(pending);
      expect(state.chatModelCatalog).toEqual(cachedModels);
    } finally {
      replacement.resolve({ models: cachedModels, sessionModelRevision: "selection-b" });
      await Promise.all(pending);
      retireChatMetadataRequests(state);
      state.sessions.dispose();
      document.documentElement.style.cssText = htmlStyle;
    }
  });

  it.each(["metadata", "picker"] as const)(
    "retains model selection through a blip, fences late %s reads, and clears on client replacement",
    async (kind) => {
      const original: ModelCatalogResult = {
        models: [{ id: "mock-1", name: "Mock 1", provider: "test", available: true }],
        modelSelectionPolicy: { restricted: true, defaultModel: "test/mock-1" },
        accountSelection: { kind: "personal", label: "Personal", authProfileId: "test:personal" },
      };
      const stale = createDeferred<ModelCatalogResult>();
      const refreshed = createDeferred<ModelCatalogResult>();
      const store = createGatewayStoreTestStore();
      store.gateway.start();
      let reads = 0;
      const request = makeRequestMock({
        "models.list": () =>
          ++reads === 1 ? original : reads === 2 ? stale.promise : refreshed.promise,
        "chat.metadata": { commands: [] },
        "chat.startup": { messages: [], metadata: { commands: [] } },
        "chat.history": { messages: [] },
        "sessions.list": createSessionsListResult(),
        "agents.list": makeBootRoster(),
      });
      store.current().request.mockImplementation(async (method, params) => request(method, params));
      const hello = {
        ...gatewayHelloForMethods(["chat.metadata", "chat.startup", "models.list"]),
        snapshot: {
          presence: [
            { ts: 1, instanceId: store.current().instanceId, user: { id: "catalog-user" } },
          ],
        },
      };
      store.current().testOptions.onHello?.(hello);
      const client = store.gateway.snapshot.client!;
      const { pane, state } = createTestChatPane({ client });
      pane.context = { ...pane.context, gateway: store.gateway };
      state.loadAssistantIdentity = vi.fn(async () => undefined);
      state.chatModelSwitchPromises = {};
      pane.applyGatewaySnapshot(store.gateway.snapshot);
      const unsubscribe = store.gateway.subscribe((snapshot) =>
        pane.applyGatewaySnapshot(snapshot),
      );
      onTestFinished(() => {
        unsubscribe();
        store.gateway.stop();
      });
      const selection = () =>
        resolveChatModelSelectState({
          sessionKey: state.sessionKey,
          sessionsResult: null,
          modelOverrides: { [state.sessionKey]: "test/mock-1" },
          chatModelCatalog: state.chatModelCatalog,
          modelSelectionPolicy: state.chatModelSelectionPolicy,
          catalogInitialized: state.chatModelCatalogInitialized,
        });
      const expectOriginal = () => {
        expect(state.chatModelCatalog).toEqual(original.models);
        expect(state.chatModelSelectionPolicy).toEqual(original.modelSelectionPolicy);
        expect(state.chatAccountSelection).toEqual(original.accountSelection);
        expect(selection()).toMatchObject({
          currentOverride: "test/mock-1",
          defaultLabel: "Default (Mock 1)",
          options: [{ value: "test/mock-1", label: "Mock 1" }],
        });
      };
      await refreshChatModelCatalogOnDemand(state);
      state.chatModelPickerOpenSessionKey = state.sessionKey;
      expectOriginal();
      invalidateModelCatalogCache(client);
      const pending =
        kind === "picker" ? refreshChatModelCatalogOnDemand(state) : refreshChatMetadata(state);
      expect(reads).toBe(2);

      store
        .current()
        .testOptions.onClose?.({ code: 1006, reason: "network unavailable", willRetry: true });
      await refreshChatMetadata(state);
      expectOriginal();
      expect(composerControls(state).model.modelCatalogState.status).toBe("offline");
      expect(state.chatModelsLoading).toBe(false);
      const readsBeforeReconnect = reads;
      store.current().testOptions.onHello?.(hello);
      await waitForFast(() => expect(reads).toBe(readsBeforeReconnect + 1));
      expectOriginal();
      stale.resolve({
        models: [{ ...original.models[0]!, available: false, unavailableReason: "missing-auth" }],
        accountSelection: { kind: "shared", label: "Old account", authProfileId: "test:old" },
      });
      await pending;
      expectOriginal();

      const fresh = {
        ...original,
        models: [{ ...original.models[0]!, name: "Fresh Mock 1" }],
      };
      refreshed.resolve(fresh);
      await waitForFast(() => expect(state.chatModelCatalog).toEqual(fresh.models));
      expect(selection().defaultLabel).toBe("Default (Fresh Mock 1)");
      expect(selection().options).toEqual([{ value: "test/mock-1", label: "Fresh Mock 1" }]);
      expect(state.chatModelCatalogError).toBeNull();

      store.gateway.connect();
      expect(state.chatModelCatalog).toEqual([]);
      expect(state.chatModelCatalogInitialized).toBe(false);
      expect(state.chatModelSelectionPolicy).toBeUndefined();
      expect(state.chatAccountSelection).toBeNull();
      expect(selection().defaultLabel).toBe("Default model");
      expect(selection().options).toEqual([]);
    },
  );

  it("keeps a natively dismissed model picker closed when account loading settles", async () => {
    const accounts = createDeferred<UsersListModelAccountsResult>();
    const request = makeRequestMock({
      "models.list": () => ({
        models: cachedModels,
        accountSelection: {
          kind: "personal",
          label: "Personal workspace",
          authProfileId: "openai:personal",
        },
      }),
      "models.authStatus": { ts: 1, providers: [] },
      "users.listModelAccounts": () => accounts.promise,
    });
    const { state } = createRefreshChatPane(createTestGatewayClient(request));
    state.sessionKey = "agent:main:main";
    state.sessionsResult = createSessionsListResult({
      defaultsModel: "cached-model",
      defaultsProvider: "openai",
    });
    await refreshChatModelCatalogOnDemand(state);
    state.chatModelPickerOpenSessionKey = state.sessionKey;
    const container = mountPicker(state);
    flush();
    const picker = container.querySelector<HTMLDetailsElement>(".chat-controls__model-picker")!;
    expect(picker.open).toBe(true);
    await menuReady(container);
    const account = container.querySelector<HTMLButtonElement>(".chat-controls__account-trigger")!;
    const spinner = () => account.querySelector(".chat-controls__account-spinner");
    await waitForSolid(() => expect(spinner()).not.toBeNull());
    expect(account.disabled).toBe(true);

    container.querySelector<HTMLElement>("[data-chat-model-select]")!.click();
    flush();
    expect(picker.open).toBe(false);
    accounts.resolve({ profileId: "owner", links: [], accounts: [] });
    await waitForSolid(() => expect(spinner()).toBeNull());
    expect(picker.open).toBe(false);
  });

  it.each([
    { entry: "direct", retained: false },
    { entry: "direct", retained: true },
    { entry: "automatic", retained: false },
    { entry: "automatic", retained: true },
  ])(
    "rechecks a failed $entry catalog with retained models $retained",
    async ({ entry, retained }) => {
      const checking = createDeferred<ModelCatalogResult>();
      const request = makeRequestMock({ "models.list": () => checking.promise });
      const client = createTestGatewayClient(request);
      const { state } = createRefreshChatPane(client);
      state.sessionKey = "agent:main:main";
      state.chatModelCatalogInitialized = false;
      state.chatModelPickerOpenSessionKey = state.sessionKey;
      const container = mountPicker(state, true, () => checking.resolve({ models: [] }));
      if (retained) {
        const scope = seedCatalog(client, state.sessionKey, { models: cachedModels });
        await refreshChatModelCatalogOnDemand(state);
        invalidateModelCatalogCache(client, scope);
      }
      request.mockRejectedValueOnce(new Error("Previous runtime preparation failed"));
      await refreshChatModelCatalogOnDemand(state);
      expect(state.chatModelCatalogError).toContain("Previous runtime preparation failed");
      expect(state.chatModelCatalog).toEqual(retained ? cachedModels : []);
      const failureLabel = retained
        ? "Couldn’t refresh the model list. Reopen the model picker to try again."
        : "Models unavailable";
      await menuReady(container);

      expect(container.textContent).toContain(failureLabel);

      const refresh =
        entry === "automatic" ? refreshChatMetadata(state) : refreshChatModelCatalogOnDemand(state);
      expect(applyChatModelCatalogSnapshot(state)).toBe(false);
      flush();
      expect(state.chatModelsLoading).toBe(true);
      expect(container.querySelector('[data-chat-model-catalog-state="error"]')).toBeNull();

      expect(container.textContent).not.toContain(failureLabel);
      if (retained) {
        expect(container.textContent).not.toContain("Refreshing models…");
        expect(container.querySelector(".btn__spinner")).toBeNull();
        expect(
          container
            .querySelector<HTMLElement>("[data-chat-model-option]")
            ?.getAttribute("aria-disabled"),
        ).toBeNull();
        expect(container.textContent).toContain("Cached Model");
      } else {
        expect(container.querySelector('[data-chat-model-catalog-state="loading"]')).toBeNull();
      }

      checking.reject(new Error("Runtime preparation still failed"));
      await refresh;
      flush();
      expect(container.querySelector('[data-chat-model-catalog-state="error"]')).not.toBeNull();
      expect(container.textContent).toContain(failureLabel);
      expect(container.querySelector(".btn__spinner")).toBeNull();
      expect(container.textContent).not.toContain("Loading models…");
      expect(state.chatModelCatalogError).toContain("Runtime preparation still failed");

      request.mockResolvedValueOnce({ models: cachedModels });
      await refreshChatModelCatalogOnDemand(state);
      flush();

      expect(container.textContent).toContain("Cached Model");
      expect(container.querySelector("[data-chat-model-catalog-state]")).toBeNull();
    },
  );

  it.each<{ label: string; cachedCatalog?: ModelCatalogResult }>([
    {
      label: "warm restricted",
      cachedCatalog: {
        models: cachedModels,
        modelSelectionPolicy: { restricted: true, defaultModel: "openai/cached-model" },
      },
    },
    { label: "cold" },
  ])(
    "revalidates the $label configured model catalog when the picker opens",
    async ({ cachedCatalog }) => {
      const catalog = createDeferred<ModelCatalogResult>();
      const session: GatewaySessionRow = {
        key: "main",
        agentId: "main",
        sessionId: "picker-session",
        kind: "direct",
        updatedAt: 1,
        contextTokens: 8192,
      };
      const request = makeRequestMock({
        "models.authStatus": { ts: 1, providers: [] },
        "sessions.describe": { session: { ...session, contextTokens: 262144 } },
        "models.list": () => catalog.promise,
      });
      const client = createTestGatewayClient(request);
      const { state } = createRefreshChatPane(client);
      state.sessionKey = session.key;
      state.sessionsResult = { ...createSessionsListResult(), sessions: [session] };
      if (cachedCatalog) {
        const scope = seedCatalog(client, "main", cachedCatalog);
        const initialized = refreshChatModelCatalogOnDemand(state);
        expect(state.chatModelCatalogInitialized).toBe(true);
        expect(state.chatModelSelectionPolicy).toEqual(cachedCatalog.modelSelectionPolicy);
        expect(state.chatModelCatalog).toEqual(cachedCatalog.models);
        expect(request).not.toHaveBeenCalled();
        await initialized;
        await refreshChatModelCatalogOnDemand(state);
        invalidateModelCatalogCache(client, scope);
      }
      const container = mountPicker(state);
      flush();

      const picker = container.querySelector<HTMLDetailsElement>(".chat-controls__model-picker");
      picker!.open = true;
      picker!.dispatchEvent(new Event("toggle"));

      expect(state.chatModelPickerOpenSessionKey).toBe("main");
      expect(request).toHaveBeenCalledWith("models.list", {
        view: "configured",
        agentId: "main",
        sessionKey: "main",
      });
      expect(state.chatModelsLoading).toBe(!cachedCatalog);
      const freshModels = [freshModel];
      catalog.resolve({
        models: freshModels,
        ...(cachedCatalog?.modelSelectionPolicy
          ? { modelSelectionPolicy: { restricted: true, defaultModel: "openai/fresh-model" } }
          : {}),
      });
      await vi.waitFor(() => expect(state.chatModelCatalog).toEqual(freshModels));
      await vi.waitFor(() => expect(state.sessionsResult?.sessions[0]?.contextTokens).toBe(262144));
    },
  );

  it("retains the current catalog after sign-in while the replacement is held", async () => {
    const startup = createDeferred<unknown>();
    const catalog = createDeferred<unknown>();
    const client = createTestGatewayClient(
      makeRequestMock({
        "chat.startup": () => startup.promise,
        "models.list": () => catalog.promise,
      }),
    );
    const { state: host } = createRefreshChatPane(client);
    host.sessionKey = "agent:main";
    host.hello = gatewayHelloForMethods(["chat.metadata", "chat.startup"], []);
    onTestFinished(() => retireChatMetadataRequests(host));
    const previous = [{ ...cachedModel, available: true }];
    const replacement = [{ ...freshModel, available: true }];
    const scope = { agentId: "main", sessionKey: host.sessionKey };
    const release = subscribeChatMetadata(client, scope, () => {});
    beginChatMetadataPublication(client, scope).publish({
      commands: [],
    });
    seedCatalog(client, host.sessionKey, { models: previous });
    await refreshChatModelCatalogOnDemand(host);
    invalidateChatMetadataStore(
      client,
      undefined,
      undefined,
      modelCatalogEventInvalidation({
        event: "chat.metadata.changed",
        payload: { modelCatalogChanged: true, authChanged: true },
      }),
    );
    const refresh = refreshPageChat(host, {
      awaitHistory: true,
      deferBranches: true,
      startup: true,
    });
    release();

    expect(host.chatModelCatalog).toEqual(previous);
    expect(host.chatModelsLoading).toBe(false);

    startup.resolve({
      messages: [],
      metadata: {
        commands: [],
      },
    });
    catalog.resolve({ models: replacement });
    await expect(refresh).resolves.toBeUndefined();
    await waitForFast(() => expect(host.chatModelCatalog).toEqual(replacement));
  });
});
