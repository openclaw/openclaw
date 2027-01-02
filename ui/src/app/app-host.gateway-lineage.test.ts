import { parseControlUiFocusLocation } from "@openclaw/session-url-contract";
import { flush } from "solid-js";
/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { GatewayHelloOk } from "../api/gateway.ts";
import type { AgentsListResult } from "../api/types.ts";
import type { LoginGateElement } from "../components/login-gate-solid.tsx";
import { listStoredChatOutboxes } from "../lib/chat/outbox-store-projection.ts";
import "../components/login-gate-solid.tsx";
import { captureChatOutboxAdmission, storageTargetForComposer } from "../lib/chat/outbox-store.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import * as toast from "../lib/toast.ts";
import {
  createComposerContainer,
  createComposerProps,
  disposeComposer,
  renderComposerInto,
  resetComposerFixture,
} from "../pages/chat/chat-composer.test-support.ts";
import { admitQueuedMessageForSession } from "../pages/chat/chat-outbox-admission.test-support.ts";
import { chatOutboxOwner } from "../pages/chat/chat-outbox-owner.ts";
import { createTestChatPane } from "../pages/chat/chat-pane.test-support.ts";
import { handleSendChat } from "../pages/chat/chat-send-submit.ts";
import {
  activeQueuedMessageEdit,
  beginQueuedMessageEdit,
  cancelQueuedMessageEdit,
  updateQueuedMessageEdit,
} from "../pages/chat/queued-message-edit.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { createUpdateRunFixture } from "../test-helpers/update-run.ts";
import { mountOpenClawApp } from "./app-root.tsx";
import { resolveControlUiDocumentMode } from "./approval-deep-link.ts";
import { makeBootRoster } from "./bootstrap.test-support.ts";
import { bootstrapApplication, type ApplicationRuntime } from "./bootstrap.ts";
import type { ApplicationContext, ApplicationGateway } from "./context.ts";
import {
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO as HELLO,
} from "./gateway-store.test-support.ts";
import { setNativeControlHost } from "./native-web-chrome.ts";
import { loadSettings } from "./settings.ts";
import { bindUpdateToast } from "./update-toast.ts";

// mock-isolation: Keep shell UI subscriptions out of the Gateway lineage and outbox fixture.
vi.mock("./app-host.tsx", () => ({
  OpenClawShell: () => document.createElement("openclaw-app-shell"),
}));

const mountedSurfaces: Array<() => void> = [];

function createGatewayHarness() {
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
  const { gateway, clients } = createGatewayStoreTestStore({
    settings: loadSettings(),
    configureClient(client) {
      Object.assign(client, { recoveryScope: undefined, recoveryScopeReady: false });
      const stop = client.stop.bind(client);
      client.stop = () => {
        Object.assign(client, { recoveryScopeReady: false });
        stop();
      };
      client.request.mockImplementation(async (method: string) => {
        const replies: Record<string, unknown> = {
          "sessions.list": sessionsResult([], 1),
          "chat.startup": { messages: [] },
          "chat.history": { messages: [] },
          "chat.metadata": { models: [], commands: [] },
          "sessions.branches.list": { branches: [] },
        };
        return replies[method] ?? {};
      });
    },
  });
  return {
    gateway,
    clients,
    hello: (index = 0, hello = HELLO) => clients[index]!.testOptions.onHello?.(hello),
    close: (index = 0, reason = "login required", willRetry = true) =>
      clients[index]!.testOptions.onClose?.({ code: 1006, reason, willRetry }),
    recover: (scope: string, index = 0) => {
      Object.assign(clients[index]!, { recoveryScope: scope, recoveryScopeReady: true });
      clients[index]!.testOptions.onRecoveryScopeChange?.();
    },
    starting: (index = 0) =>
      clients[index]!.testOptions.onClose?.({
        code: 4013,
        reason: "gateway starting",
        willRetry: true,
        error: {
          code: "UNAVAILABLE",
          message: "gateway starting; retry shortly",
          details: { reason: "startup-sidecars" },
          retryable: true,
          retryAfterMs: 250,
        },
      }),
  };
}

async function settleRootContent(): Promise<void> {
  flush();
  await Promise.resolve();
  flush();
}

async function createGatewaySurface(
  gateway: ApplicationGateway,
  path = "/chat",
  initialPendingGatewayUrl: string | null = null,
) {
  const { pathname, search } = new URL(path, "https://gateway.example");
  let pendingGatewayUrl = initialPendingGatewayUrl;
  const base = bootstrapApplication();
  const changes = createChangeListeners();
  const consume = () => {
    pendingGatewayUrl = null;
    changes.publish();
  };
  const runtime: ApplicationRuntime = {
    ...base,
    context: { ...base.context, gateway },
    documentMode: resolveControlUiDocumentMode(pathname, ""),
    focusLocation: parseControlUiFocusLocation({ pathname, search }, ""),
    subscribePendingGateway: changes.subscribe,
    get pendingGatewayConnection() {
      return pendingGatewayUrl ? { gatewayUrl: pendingGatewayUrl, token: null } : null;
    },
    confirmPendingGatewayConnection: vi.fn(consume),
    cancelPendingGatewayConnection: vi.fn(consume),
    start: async () => {},
  };
  const container = document.createElement("openclaw-app");
  document.body.append(container);
  const dispose = mountOpenClawApp(container, runtime);
  mountedSurfaces.push(() => {
    dispose();
    container.remove();
  });
  await settleRootContent();
  return { runtime, container, draw: settleRootContent };
}

afterEach(async () => {
  for (const dispose of mountedSurfaces.splice(0)) {
    dispose();
  }
  await vi.dynamicImportSettled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Control UI Gateway target lineage", () => {
  it.each([
    { pathname: "/focus/dashboard/main", phase: "connecting" },
    { pathname: "/settings/connection", phase: "connecting" },
    { pathname: "/settings/connection", phase: "stopped" },
    { pathname: "/approve/pending", phase: "connected" },
  ])(
    "keeps Gateway confirmation actionable at $pathname while $phase",
    async ({ pathname, phase }) => {
      const { gateway, hello, close } = createGatewayHarness();
      gateway.start();
      if (phase === "connected") {
        hello();
      } else if (phase === "stopped") {
        close(0, "login required", false);
      }
      for (const action of ["onConfirm", "onCancel"] as const) {
        const pendingGatewayUrl = "wss://pending-gateway.example";
        const { runtime, container, draw } = await createGatewaySurface(
          gateway,
          pathname,
          pendingGatewayUrl,
        );
        await vi.dynamicImportSettled();
        await draw();
        const confirmations = container.querySelectorAll("openclaw-gateway-url-confirmation");
        expect(confirmations).toHaveLength(1);
        const confirmation = confirmations[0]!;
        expect(confirmation.closest("openclaw-tooltip-provider")).not.toBeNull();
        await vi.waitFor(() =>
          expect(confirmation.querySelector(".gateway-switch__host--next code")?.textContent).toBe(
            pendingGatewayUrl,
          ),
        );
        if (pathname.startsWith("/approve/")) {
          expect(container.querySelector("openclaw-approval-page")).toBeNull();
        }
        confirmation
          .querySelector<HTMLButtonElement>(
            action === "onConfirm"
              ? ".gateway-switch__actions .primary"
              : ".gateway-switch__actions .btn:not(.primary)",
          )!
          .click();
        await draw();
        expect(container.querySelector("openclaw-gateway-url-confirmation")).toBeNull();
        expect(
          action === "onConfirm"
            ? runtime.confirmPendingGatewayConnection
            : runtime.cancelPendingGatewayConnection,
        ).toHaveBeenCalledOnce();
      }
      gateway.stop();
    },
  );

  it.each([
    { incognito: false, nextRecovery: "synthetic-recovery-a" },
    { incognito: true, nextRecovery: "synthetic-recovery-b" },
  ])(
    "binds retained queue edits across recovery $nextRecovery (Incognito: $incognito)",
    async ({ incognito, nextRecovery }) => {
      vi.stubGlobal("requestIdleCallback", vi.fn());
      vi.stubGlobal("requestAnimationFrame", () => 1);
      vi.stubGlobal("cancelAnimationFrame", () => undefined);
      const { gateway, clients, hello: admit, close, recover } = createGatewayHarness();
      const sessionKey = "agent:main:main";
      const agentsList = makeBootRoster() satisfies AgentsListResult;
      const hello: GatewayHelloOk = {
        ...HELLO,
        auth: { role: "operator", scopes: ["operator.read", "operator.write"] },
        snapshot: {
          sessionDefaults: { defaultAgentId: "main", mainKey: "main", mainSessionKey: sessionKey },
        },
      };
      gateway.connect({ gatewayUrl: "wss://synthetic-owner.example.test" });
      admit(0, hello);
      recover("synthetic-recovery-a");
      const sessions = createTestSessionCapability(gateway);
      const { pane, state } = createTestChatPane({ client: gateway.snapshot.client!, sessions });
      state.sessionKey = sessionKey;
      state.agentsList = agentsList;
      state.settings = { ...loadSettings(), gatewayUrl: gateway.connection.gatewayUrl, sessionKey };
      state.selectedChatSessionIncognito = incognito;
      state.loadAssistantIdentity = vi.fn(async () => undefined);
      pane.presented = false;
      pane.context = {
        ...pane.context,
        gateway,
        agents: { state: { agentsList }, ensureList: async () => agentsList },
      } as unknown as ApplicationContext;
      pane.applyGatewaySnapshot(gateway.snapshot);
      const releasePane = gateway.subscribe(pane.applyGatewaySnapshot.bind(pane));
      const releaseOutbox = chatOutboxOwner(state).subscribe(state);
      const { container: shellContainer, draw: drawShell } = await createGatewaySurface(gateway);
      await drawShell();
      await vi.dynamicImportSettled();
      await settleRootContent();
      const originalShell = shellContainer.querySelector("openclaw-app-shell");
      expect(originalShell).not.toBeNull();
      const releaseShell = gateway.subscribe(() => {
        void drawShell();
      });
      const composer = createComposerContainer();
      try {
        expect(
          admitQueuedMessageForSession(state, captureChatOutboxAdmission(state, sessionKey), {
            id: "owner-row",
            text: "Original queued message",
            createdAt: 1000,
            sessionKey,
            sendState: "waiting-reconnect",
          }),
        ).toBe(true);
        expect(beginQueuedMessageEdit(state, "owner-row")).toBe("started");
        const captured = state.chatQueuedEdit!;
        const initialClient = state.client;
        const outboxes = listStoredChatOutboxes(state);
        const originalScope = { settings: state.settings, client: initialClient };
        const originalTarget = storageTargetForComposer(state);
        const originalBytes = sessionStorage.getItem(originalTarget.key);
        expect(originalBytes).not.toBeNull();
        Object.defineProperty(clients[0]!, "recoveryScopeReady", { value: false });
        close(0, "offline");
        expect(state.connected).toBe(false);
        expect(updateQueuedMessageEdit(state, "Unsaved offline correction")).toBe(true);
        expect(activeQueuedMessageEdit(state)).toBe(captured);
        gateway.connect();
        expect(gateway.snapshot.phase).toBe("reconnecting");
        await drawShell();
        expect(shellContainer.querySelector("openclaw-app-shell")).toBe(originalShell);
        const sameOwner = nextRecovery === "synthetic-recovery-a";
        const owner = sameOwner ? 0 : 1;
        if (sameOwner) {
          admit(0, hello);
        } else {
          const nextHello = { ...hello, auth: { ...hello.auth, recoveryScope: nextRecovery } };
          admit(0, nextHello);
          admit(1, nextHello);
        }
        expect.soft(activeQueuedMessageEdit(state)).toBeNull();
        expect.soft(cancelQueuedMessageEdit(state)).toBe(false);
        expect(beginQueuedMessageEdit(state, captured.id)).toBe("unavailable");
        recover(nextRecovery, owner);
        await vi.waitFor(() => expect(state.chatLoading).toBe(false));
        const active = activeQueuedMessageEdit(state);
        const props = createComposerProps({
          queue: state.chatQueue,
          sessionKey,
          queuedEdit: {
            editingId: active?.id ?? null,
            editingText: active?.draftText,
            source: active?.source,
            onCancel: () => cancelQueuedMessageEdit(state),
          },
        });
        renderComposerInto(composer, props);
        flush();
        await vi.dynamicImportSettled();
        flush();
        if (!sameOwner) {
          await handleSendChat(state, captured.draftText, {
            resumeQueuedMessageEditId: captured.id,
            attachmentsOverride: captured.attachments,
          });
          expect(clients[owner]!.request.mock.calls.map(([method]) => method)).not.toContain(
            "chat.send",
          );
        }
        expect(listStoredChatOutboxes(state)).toEqual(sameOwner ? outboxes : []);
        expect(sessionStorage.getItem(originalTarget.key)).toBe(originalBytes);
        expect(listStoredChatOutboxes(originalScope)).toEqual(outboxes);
        expect(shellContainer.querySelector("openclaw-app-shell")).toBe(originalShell);
        expect(pane.state).toBe(state);
        expect(state.client).toBe(clients[owner]);
        expect.soft(Boolean(active)).toBe(sameOwner);
        const editInput = composer.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input");
        expect.soft(editInput?.value ?? null).toBe(sameOwner ? captured.draftText : null);
        if (sameOwner) {
          const settings = state.settings;
          state.settings = { ...settings, gatewayUrl: "wss://different-owner.example.test" };
          expect(activeQueuedMessageEdit(state)).toBeNull();
          expect(cancelQueuedMessageEdit(state)).toBe(false);
          expect(state.chatQueuedEdit).toBe(captured);
          state.settings = settings;
        }
        expect.soft(cancelQueuedMessageEdit(state)).toBe(sameOwner);
        if (!sameOwner) {
          expect.soft(state.chatQueuedEdit).toBe(captured);
        }
      } finally {
        releaseShell();
        releasePane();
        releaseOutbox();
        disposeComposer(composer);
        pane.disconnectedCallback();
        sessions.dispose();
        gateway.stop();
        await resetComposerFixture();
      }
    },
  );

  it("shows the shell while a newly selected Gateway's first attempt retries", async () => {
    const { gateway, hello, close } = createGatewayHarness();
    gateway.start();
    hello();
    gateway.connect({ gatewayUrl: "wss://other-gateway.example.test" });
    close(1, "remote refused");

    const { container } = await createGatewaySurface(gateway);
    await vi.waitFor(() => {
      expect(container.innerHTML).toContain("<openclaw-app-shell");
      expect(container.innerHTML).not.toContain("<openclaw-login-gate");
    });
  });

  it("re-scopes credentials when the login draft changes Gateway", async () => {
    const { gateway, clients, close } = createGatewayHarness();
    gateway.connect({ token: "old-token", password: "old-password" });
    close(0, "login required", false);
    const { container } = await createGatewaySurface(gateway);
    const login = container.querySelector<LoginGateElement>("openclaw-login-gate")!;

    login.props!.onGatewayUrlChange("wss://other-gateway.example.test");
    await settleRootContent();
    login.props!.onConnect();

    expect([clients[1]?.testOptions.token, clients[1]?.testOptions.password]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("shows the shell during startup after a manual connection attempt", async () => {
    const { gateway, hello, close, starting } = createGatewayHarness();
    gateway.start();
    close(0, "manual connection required", false);
    const { container, draw } = await createGatewaySurface(gateway);
    const login = container.querySelector<LoginGateElement>("openclaw-login-gate")!;

    login.props!.onConnect();
    starting(1);
    await draw();

    await vi.waitFor(() => {
      expect(container.innerHTML).toContain("<openclaw-app-shell");
      expect(container.innerHTML).not.toContain("<openclaw-login-gate");
    });

    hello(1, { ...HELLO, auth: { role: "operator", scopes: ["operator.read"] } });
    await draw();
    await vi.dynamicImportSettled();
    await settleRootContent();
    expect(container.innerHTML).toContain("<openclaw-app-shell");
  });

  it("uses Android card controls instead of web Back while Browser waits", async () => {
    const { gateway } = createGatewayHarness();
    const waiting = {
      ...gateway,
      snapshot: { ...gateway.snapshot, nativeAdmission: "pending" as const },
    };
    const { container } = await createGatewaySurface(
      waiting,
      "/focus/browser?sessionKey=agent%3Amain%3Awork&target=host&profile=work&targetId=existing",
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Collapse or Close"));
    expect(container.querySelector(".connect-splash button")).toBeNull();
    const exit = container.querySelector(".connect-splash a");
    expect(exit?.textContent).toBe("Open dashboard");
    expect(exit?.getAttribute("href")).toBe("/");
  });

  it("suppresses app update notifications after late Android admission", async () => {
    const { gateway } = createGatewayHarness();
    const { runtime } = await createGatewaySurface(gateway);
    vi.stubGlobal("navigator", { userAgent: "Android WebView" });
    const show = vi.spyOn(toast, "showToast");
    const overlays = runtime.context.overlays;
    const changes = createChangeListeners();
    const snapshot = {
      ...overlays.snapshot,
      updateRun: createUpdateRunFixture({ origin: { noticeSurface: "app" } }),
      updateRunAcknowledged: false,
    };
    const stop = bindUpdateToast(gateway, {
      ...overlays,
      snapshot,
      subscribe: (listener) => changes.subscribe(() => listener(snapshot)),
    });
    try {
      expect(show).toHaveBeenCalledTimes(1);
      const signal = show.mock.calls[0]?.[0].signal;
      setNativeControlHost(true);
      changes.publish();
      expect(signal?.aborted).toBe(true);
      snapshot.updateRun = { ...snapshot.updateRun, runId: "next" };
      changes.publish();
      expect(show).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      setNativeControlHost(false);
    }
  });

  it("directs a fresh native Terminal to the Android header instead of the web root", async () => {
    const { gateway } = createGatewayHarness();
    const waiting = {
      ...gateway,
      snapshot: { ...gateway.snapshot, nativeAdmission: "pending" as const },
    };
    const { container } = await createGatewaySurface(waiting, "/focus/terminal");
    expect(container.textContent).toContain("Back in the Android Settings header");
    expect(container.querySelector(".terminal-view-unavailable button")).toBeNull();
    const exit = container.querySelector(".terminal-view-unavailable a");
    expect(exit?.textContent).toBe("Open dashboard");
    expect(exit?.getAttribute("href")).toBe("/");
  });

  it.each(["desktop", "terminal"] as const)(
    "shows retryable Gateway startup in the standalone %s document",
    async (documentView) => {
      const { gateway, starting } = createGatewayHarness();
      gateway.start();
      starting();

      const { container } = await createGatewaySurface(gateway, `/focus/${documentView}`);
      expect(container.innerHTML).toContain('class="connect-splash connect-splash--skeleton"');
      expect(container.innerHTML).toContain("Gateway starting…");
    },
  );
});
