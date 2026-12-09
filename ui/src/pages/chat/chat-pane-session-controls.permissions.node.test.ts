/* @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { beginModelCatalogRead, publishModelCatalogResult } from "../../lib/model-catalog-cache.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { createMediaQueryList } from "../../test-helpers/media-query.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { renderPaneModelControl } from "./chat-pane-model-control.test-support.ts";
import { renderControls } from "./chat-pane-session-controls.test-support.ts";
import { readChatPaneMutationAccess } from "./chat-pane-session-controls.ts";
import { switchChatModel, switchChatSetting } from "./chat-session.ts";
import { getPendingChatPickerPatch, patchChatSessionSettings } from "./chat-settings-patches.ts";
import { createPageState } from "./chat-state-page.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";
import { ChatPermissionPicker } from "./components/chat-permission-picker.tsx";
import { setChatRunOwner } from "./history-merge.ts";
import { cacheChatSessionSnapshot } from "./session-message-cache.ts";

beforeEach(() => {
  // jsdom has no Web Animations API; the browser suite owns motion proof.
  vi.stubGlobal("matchMedia", (query: string) =>
    createMediaQueryList(query, query === "(prefers-reduced-motion: reduce)"),
  );
});

async function createControlsFixture(
  scope: string,
  sharingRole: GatewaySessionRow["sharingRole"] = "owner",
  globalTarget?: { sessionKey: string; rowAgentId: string },
) {
  const speedPreference: Pick<GatewaySessionRow, "fastMode" | "effectiveFastMode"> = {
    fastMode: false,
  };
  const selectedSession = {
    key: globalTarget ? "global" : "agent:main:existing",
    ...(globalTarget ? { agentId: globalTarget.rowAgentId } : {}),
    kind: globalTarget ? "global" : "direct",
    sessionId: "existing-session",
    sharingRole,
    model: "gpt-test-a",
    modelProvider: "openai",
    thinkingLevel: "low",
    ...speedPreference,
    thinkingLevels: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
    contextWindow: "standard",
    contextWindowDefault: "standard",
    contextWindows: [
      { id: "standard", label: "Standard", contextWindow: 100000 },
      { id: "extended", label: "Extended", contextWindow: 200000 },
    ],
  } satisfies GatewaySessionRow;
  const sessionsResult = { ...createSessionsListResult(), sessions: [selectedSession] };
  const fixtureHost = makeChatHost({
    sessionKey: globalTarget?.sessionKey ?? selectedSession.key,
    ...(globalTarget
      ? {
          assistantAgentId: "work",
          agentsList: { defaultId: "main", mainKey: "main", scope: "global", agents: [] },
          sessionsResultAgentId: globalTarget.rowAgentId,
        }
      : {}),
    sessionsResult,
    hello: sessionMutationGatewayHello([scope]),
    chatModelCatalog: [
      { id: "gpt-test-a", name: "Test model", provider: "openai", supportsFastMode: true },
      { id: "gpt-test-b", name: "Other model", provider: "openai", supportsFastMode: true },
    ],
    chatModelSwitchPromises: {},
    requestHandlers: {
      "sessions.patch": { ok: true, key: selectedSession.key, entry: selectedSession },
      "sessions.list": sessionsResult,
      "users.listModelAccounts": { accounts: [], links: [], profileId: "viewer" },
    },
  });
  const context = createInitializationContext();
  const state = Object.assign(
    createPageState(context, { afterCommit: () => () => {} }, { dispatchEvent: () => true }),
    fixtureHost,
    { chatModelCatalogInitialized: true },
  );
  const catalogScope = {
    agentId: resolveChatAgentId(state) ?? undefined,
    sessionKey: state.sessionKey,
  };
  expect(
    publishModelCatalogResult(beginModelCatalogRead(state.client!, catalogScope), catalogScope, {
      models: state.chatModelCatalog,
    }),
  ).toBe(true);
  const visibleSession = selectedChatSessionRow(state);
  const access = readChatPaneMutationAccess(
    {
      ...context.gateway.snapshot,
      client: state.client,
      phase: "connected",
      hello: state.hello,
    },
    state.sessionKey,
    visibleSession,
  );
  const controls = renderControls(state, {
    selectedSession: visibleSession,
    modelAccess: access.model,
    effortAccess: access.effort,
    contextWindowAccess: access.contextWindow,
    permissionAccess: access.permission,
    canSelectFull: scope === "operator.admin",
  });
  const container = document.createElement("div");
  document.body.append(container);
  renderPaneModelControl(controls.composerControls, container, true);
  // Await lazy module work before starting the DOM readiness deadline.
  await import("./components/chat-model-picker-panel.tsx");
  await waitForSolid(() =>
    expect(container.querySelector(".chat-controls__model-menu")).not.toBeNull(),
  );
  const effort = container.querySelector<HTMLDetailsElement>(".chat-controls__effort-picker")!;
  effort.open = true;
  effort.dispatchEvent(new Event("toggle"));
  await import("./components/chat-effort-picker-panel.tsx");
  await waitForSolid(() =>
    expect(container.querySelector("[data-chat-thinking-slider]")).not.toBeNull(),
  );
  return { state, selectedSession, access, controls, container };
}

describe("chat pane model-setting permissions", () => {
  it("explains why a read-only connection cannot change Effort or session permissions", async () => {
    const { controls, container } = await createControlsFixture("operator.read");
    const effort = container.querySelector("[data-chat-thinking-select]");
    const reason = "You need write access to this session to change Effort.";
    expect(effort?.getAttribute("title")).toBe(reason);
    expect(effort?.getAttribute("aria-description")).toBe(reason);
    const picker = mountSolid(ChatPermissionPicker, controls.permissionPicker!);
    expect(
      picker.container
        .querySelector("[data-chat-permission-select]")
        ?.getAttribute("aria-description"),
    ).toBe("You don’t have permission to change this session’s permissions.");
  });

  it("explains why an inherited Antigravity model cannot grant Full access", async () => {
    const { state, selectedSession } = await createControlsFixture("operator.admin");
    const controls = renderControls(state, {
      selectedSession: {
        ...selectedSession,
        modelProvider: "antigravity-native",
        modelOverrideSource: null,
        permissionMode: "guarded",
      },
    });
    const root = document.body.appendChild(document.createElement("div"));
    const picker = mountSolid(ChatPermissionPicker, controls.permissionPicker, root);
    try {
      picker.container.querySelector<HTMLButtonElement>("[data-chat-permission-select]")!.click();
      await waitForSolid(() => {
        const full = picker.container.querySelector('[data-chat-permission-option="full"]');
        expect(full?.matches(":disabled")).toBe(true);
        expect(full?.textContent).toContain("Choose a specific Antigravity model");
      });
      expect(state.request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
    } finally {
      picker.dispose();
      root.remove();
    }
  });

  it("uses live permission facts while the model catalog is still unavailable", async () => {
    const { state, selectedSession, access } =
      await createControlsFixture("operator.sessions.write");
    state.chatModelCatalogInitialized = false;
    cacheChatSessionSnapshot(
      state.chatMessagesBySession,
      state,
      { sessionKey: state.sessionKey },
      {
        messages: [],
        pagination: { hasMore: false },
        sessionId: selectedSession.sessionId,
        composer: { id: "saved", provider: "openai", name: "Saved", permissionMode: "full" },
      },
    );
    const controls = renderControls(state, {
      selectedSession: { ...selectedSession, permissionMode: "workspace" },
      permissionAccess: access.permission,
    });
    expect(controls.composerControls.model.snapshot).toBeDefined();
    expect(controls.permissionPicker).toMatchObject({ mode: "workspace", disabled: false });
  });
  it("lists model accounts on picker open only when the connection can read them", async () => {
    const sessionOnly = await createControlsFixture("operator.sessions.write");
    expect(sessionOnly.state.request).not.toHaveBeenCalledWith("users.listModelAccounts", {});
    const reader = await createControlsFixture("operator.write");
    expect(reader.state.request).toHaveBeenCalledExactlyOnceWith("users.listModelAccounts", {});
  });
  it("persists an explicit Standard choice over inherited speed", async () => {
    const { state, selectedSession, container } =
      await createControlsFixture("operator.sessions.write");
    delete selectedSession.fastMode;
    selectedSession.effectiveFastMode = false;
    renderPaneModelControl(renderControls(state).composerControls, container);
    const standard = container.querySelector<HTMLButtonElement>('[data-chat-speed-option="off"]')!;
    expect(standard.getAttribute("aria-checked")).toBe("true");
    expect(standard.disabled).toBe(false);
    state.request.mockImplementation(async (method, params) => {
      if (method === "sessions.patch") {
        if (
          !params ||
          typeof params !== "object" ||
          !("fastMode" in params) ||
          params.fastMode !== false
        ) {
          throw new Error("Expected explicit Standard patch");
        }
        selectedSession.fastMode = params.fastMode;
        return { ok: true, key: selectedSession.key, entry: selectedSession };
      }
      return { ...createSessionsListResult(), sessions: [selectedSession] };
    });
    standard.click();
    await getPendingChatPickerPatch(state, state.sessionKey);
    expect(state.request).toHaveBeenCalledWith(
      "sessions.patch",
      expect.objectContaining({
        key: selectedSession.key,
        expectedSessionId: selectedSession.sessionId,
        fastMode: false,
      }),
    );
    expect(selectedSession.fastMode).toBe(false);
    state.request.mockClear();
    renderPaneModelControl(renderControls(state).composerControls, container);
    container.querySelector<HTMLButtonElement>('[data-chat-speed-option="off"]')!.click();
    expect(state.request).not.toHaveBeenCalled();
  });
  it.each([
    { value: "off", saved: false },
    { value: "on", saved: true },
    { value: "ultrafast", saved: "ultrafast" },
  ] as const)(
    "saves $value during a response without interrupting it",
    async ({ value, saved }) => {
      const { state, selectedSession, container } =
        await createControlsFixture("operator.sessions.write");
      selectedSession.fastMode = value !== "on";
      state.chatRunId = "running-response";
      state.chatStream = "Existing response";
      setChatRunOwner(state, state.chatRunId);
      state.chatModelCatalog[0] = {
        ...state.chatModelCatalog[0]!,
        available: true,
        serviceTiers: ["default", "priority", "ultrafast"],
      };
      renderPaneModelControl(renderControls(state).composerControls, container);
      container
        .querySelector<HTMLButtonElement>('[data-chat-speed-option="' + value + '"]')!
        .click();
      await getPendingChatPickerPatch(state, state.sessionKey);
      expect(state.request).toHaveBeenCalledWith(
        "sessions.patch",
        expect.objectContaining({
          key: selectedSession.key,
          fastMode: saved,
          expectedSessionId: selectedSession.sessionId,
        }),
      );
      expect(
        state.request.mock.calls.some(
          ([method]) => method === "chat.abort" || method === "chat.send",
        ),
      ).toBe(false);
      expect(state.chatRunId).toBe("running-response");
      expect(state.chatStream).toBe("Existing response");
    },
  );
  it.each([
    { sessionKey: "agent:work:main", rowAgentId: "work", sharingRole: "owner", allowed: true },
    { sessionKey: "global", rowAgentId: "main", sharingRole: "owner", allowed: false },
  ] as const)(
    "dispatches settings only for the owned global target ($sessionKey, $rowAgentId, $sharingRole)",
    async ({ sessionKey, rowAgentId, sharingRole, allowed }) => {
      const { state, selectedSession, access } = await createControlsFixture(
        "operator.sessions.write",
        sharingRole,
        { sessionKey, rowAgentId },
      );
      expect([access.model.allowed, access.effort.allowed]).toEqual([allowed, allowed]);

      const results = [
        await switchChatModel(state, "openai/gpt-test-b"),
        await switchChatSetting(state, { kind: "thinkingLevel", value: "high" }),
        await switchChatSetting(state, { kind: "fastMode", value: "on" }),
      ];
      expect(results).toEqual([allowed, allowed, allowed]);

      const target = {
        key: sessionKey,
        agentId: "work",
        expectedSessionId: selectedSession.sessionId,
      };
      expect(state.request.mock.calls.filter(([method]) => method === "sessions.patch")).toEqual(
        allowed
          ? [
              ["sessions.patch", { ...target, model: "openai/gpt-test-b" }],
              ["sessions.patch", { ...target, thinkingLevel: "high" }],
              ["sessions.patch", { ...target, fastMode: true }],
            ]
          : [],
      );
    },
  );

  it.each([
    { scope: "operator.read", sharingRole: "owner", allowed: false },
    { scope: "operator.sessions.write", sharingRole: "owner", allowed: true },
    { scope: "operator.sessions.write", sharingRole: "viewer", allowed: false },
    { scope: "operator.write", sharingRole: "viewer", allowed: true },
    { scope: "operator.admin", sharingRole: "viewer", allowed: true },
  ] as const)(
    "uses exact field permissions with $scope on a $sharingRole session",
    async ({ scope, sharingRole, allowed }) => {
      const { state, selectedSession, access, controls, container } = await createControlsFixture(
        scope,
        sharingRole,
      );
      expect(access.unarchive.allowed).toBe(
        allowed && (scope === "operator.admin" || sharingRole === "owner"),
      );
      const readOnly = !allowed;
      expect(
        container.querySelector("[data-chat-model-select]")?.getAttribute("aria-disabled"),
      ).toBe(String(readOnly));
      expect(
        container.querySelector("[data-chat-thinking-select]")?.getAttribute("aria-disabled"),
      ).toBe(String(readOnly));
      const thinking = container.querySelector<HTMLInputElement>("[data-chat-thinking-slider]")!;
      const fast = container.querySelector<HTMLButtonElement>('[data-chat-speed-option="on"]')!;
      const context = container.querySelector<HTMLButtonElement>(
        ".chat-controls__context-trigger",
      )!;
      expect(thinking.disabled).toBe(readOnly);
      expect(fast.disabled).toBe(readOnly);
      expect(context.disabled).toBe(scope !== "operator.admin");
      expect(context).not.toBeNull();
      context.click();
      await controls.composerControls.model.onContextWindowSelect!("extended", state.sessionKey);
      await getPendingChatPickerPatch(state, state.sessionKey);
      if (!readOnly) {
        thinking.value = "1";
        thinking.dispatchEvent(new Event("change", { bubbles: true }));
        fast.click();
        await getPendingChatPickerPatch(state, state.sessionKey);
        expect(state.request).toHaveBeenCalledWith(
          "sessions.patch",
          expect.objectContaining({ key: selectedSession.key, fastMode: true }),
        );
        expect(state.request).toHaveBeenCalledWith(
          "sessions.patch",
          expect.objectContaining({ key: selectedSession.key, thinkingLevel: "high" }),
        );
      } else {
        fast.click();
        expect(state.request).not.toHaveBeenCalled();
      }
      const contextPatches = state.request.mock.calls.filter(
        ([method, params]) =>
          method === "sessions.patch" &&
          params &&
          typeof params === "object" &&
          "contextWindow" in params,
      );
      expect(contextPatches).toHaveLength(scope === "operator.admin" ? 1 : 0);
      container
        .querySelector<HTMLButtonElement>('[data-chat-model-option="openai/gpt-test-b"]')!
        .click();
      await getPendingChatPickerPatch(state, state.sessionKey);
      if (allowed) {
        expect(state.request).toHaveBeenCalledWith(
          "sessions.patch",
          expect.objectContaining({
            key: selectedSession.key,
            model: "openai/gpt-test-b",
            expectedSessionId: selectedSession.sessionId,
          }),
        );
      }
      for (const permissionMode of ["read-only", "guarded", "workspace", null] as const) {
        await controls.permissionPicker.onSelect(permissionMode);
      }
      await controls.permissionPicker.onSelect("full");
      const permissionPatches = state.request.mock.calls.filter(
        ([method, params]) =>
          method === "sessions.patch" &&
          params &&
          typeof params === "object" &&
          "permissionMode" in params,
      );
      expect(permissionPatches).toHaveLength(allowed ? (scope === "operator.admin" ? 5 : 4) : 0);
    },
  );

  it.each([
    { change: "scope", queued: false },
    { change: "ownership", queued: false },
    { change: "missing-row", queued: false },
    { change: "session", queued: false },
    { change: "connection", queued: false },
    { change: "scope", queued: true },
    { change: "ownership", queued: true },
    { change: "session", queued: true },
  ] as const)(
    "rechecks picker authority after changing $change (queued: $queued)",
    async ({ change, queued }) => {
      const { state, selectedSession, controls, container } = await createControlsFixture(
        queued ? "operator.sessions.write" : "operator.write",
      );
      const held = createDeferred<Awaited<ReturnType<typeof patchChatSessionSettings>>>();
      const operations: Promise<unknown>[] = [];
      if (queued) {
        state.request.mockImplementationOnce(async () => await held.promise);
        operations.push(
          patchChatSessionSettings(state, state.sessionKey, { thinkingLevel: "low" }),
          switchChatModel(state, "openai/gpt-test-b"),
          switchChatSetting(state, { kind: "thinkingLevel", value: "high" }),
          switchChatSetting(state, { kind: "fastMode", value: "on" }),
          Promise.resolve(controls.permissionPicker.onSelect("guarded")),
        );
      }
      if (change === "scope") {
        state.hello = sessionMutationGatewayHello(["operator.sessions.read"]);
      } else if (change === "ownership") {
        state.hello = sessionMutationGatewayHello(["operator.sessions.write"]);
        selectedSession.sharingRole = "viewer";
      } else if (change === "missing-row") {
        state.hello = sessionMutationGatewayHello(["operator.sessions.write"]);
        state.sessionsResult = { ...createSessionsListResult(), sessions: [] };
      } else if (change === "session") {
        selectedSession.sessionId = "replacement-session";
      } else {
        state.connectionEpoch = (state.connectionEpoch ?? 0) + 1;
      }
      if (queued) {
        held.resolve({ ok: true, path: "", key: selectedSession.key, entry: selectedSession });
        await Promise.all(operations);
        expect(
          state.request.mock.calls.filter(([method]) => method === "sessions.patch"),
        ).toHaveLength(1);
        return;
      }
      container
        .querySelector<HTMLButtonElement>('[data-chat-model-option="openai/gpt-test-b"]')!
        .click();
      const thinking = container.querySelector<HTMLInputElement>("[data-chat-thinking-slider]")!;
      thinking.value = "1";
      thinking.dispatchEvent(new Event("change", { bubbles: true }));
      container.querySelector<HTMLButtonElement>('[data-chat-speed-option="on"]')!.click();
      await controls.permissionPicker.onSelect("guarded");
      await getPendingChatPickerPatch(state, state.sessionKey);
      expect(state.request.mock.calls.filter(([method]) => method === "sessions.patch")).toEqual(
        [],
      );
    },
  );
});
