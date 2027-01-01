/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://chat-page.test/"} */

import { expect, it, onTestFinished, vi } from "vitest";

// mock-isolation: Observe page publications without mounting panes that start session requests.
vi.mock("./chat-pane.tsx", async () => {
  const { mockChatPagePane } = await import("./chat-page-pane.test-support.ts");
  return { ChatPaneView: mockChatPagePane };
});

// mock-isolation: Count page snapshot publications while retaining the real keyed DOM renderer.
vi.mock("./chat-page-pane-render.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-page-pane-render.tsx")>();
  return { ...actual, createChatPageSnapshot: vi.fn(actual.createChatPageSnapshot) };
});

import { EarlyGateway, takeEarlyGatewaySubscription } from "../../api/gateway-boot.ts";
import {
  getLatestWebSocket,
  MockWebSocket,
  useNodeFakeTimers,
  wsInstances,
} from "../../api/gateway-socket.test-support.ts";
import { ShellNavigationOwner } from "../../app/app-shell-navigation.ts";
import { patchSettings } from "../../app/settings.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
} from "../../lib/sessions/session-capability.test-support.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { createChatPageFixture, useChatPageFixture } from "./chat-page-lifecycle.test-support.ts";
import { createChatPageSnapshot } from "./chat-page-pane-render.tsx";
import { createSessionTitleSource, createSplitLayout } from "./chat-page.test-support.ts";
import { insertPane, singlePaneLayout } from "./split-layout.ts";

useChatPageFixture(true);

function watchRenders(settlePage: () => Promise<void>) {
  const render = vi.mocked(createChatPageSnapshot).mockClear();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  return {
    render,
    settle: async () => {
      frames.splice(0).forEach((frame) => frame(0));
      await settlePage();
    },
  };
}

it("leaves roster presentation updates with mounted panes", async () => {
  const { page, navigation, mount, settle: settlePage } = createChatPageFixture();
  const source = createSessionTitleSource();
  Object.assign(navigation.context, { sessions: source.sessions });
  patchSettings({ chatSplitLayout: createSplitLayout(page.data.sessionKey) });
  await mount();
  const panes = [...page.querySelectorAll("openclaw-chat-pane")];
  const { render, settle } = watchRenders(settlePage);

  for (const key of ["agent:main:other", page.data.sessionKey]) {
    source.publish(key, "Updated conversation");
    await settle();
  }

  expect(render).not.toHaveBeenCalled();
  expect([...page.querySelectorAll("openclaw-chat-pane")]).toEqual(panes);
  page.remove();
  await settlePage();
  expect(source.listeners.size).toBe(0);
});

it("refreshes route defaults on hello changes while leaving profile updates with children", async () => {
  const { navigation, mount, settle: settlePage } = createChatPageFixture();
  const listeners = new Set<(snapshot: typeof navigation.context.gateway.snapshot) => void>();
  const gateway = {
    ...navigation.context.gateway,
    subscribe: (listener: (snapshot: typeof navigation.context.gateway.snapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  Object.assign(navigation.context, { gateway });
  await mount();
  const { render, settle } = watchRenders(settlePage);

  const publish = async (patch: Partial<typeof gateway.snapshot>) => {
    gateway.snapshot = { ...gateway.snapshot, ...patch };
    listeners.forEach((listener) => listener(gateway.snapshot));
    await settle();
  };

  await publish({ selfUser: { id: "viewer", name: "Updated viewer" } });
  expect(render).not.toHaveBeenCalled();

  await publish({ hello: gatewayHelloForMethods([]) });
  expect(render).toHaveBeenCalledTimes(1);
});

it.each(["other chat", "split", "settings", "settings after reply"])(
  "reconciles unmounted opening history on navigation to %s",
  async (destination) => {
    useNodeFakeTimers();
    const href = location.href;
    const key = "agent:main:opening";
    const other = "agent:main:other";
    const options = { url: "ws://example.test" };
    const initialHistory = { limit: 80 };
    wsInstances.length = 0;
    vi.stubGlobal("WebSocket", MockWebSocket);
    history.replaceState(null, "", "/chat/main/opening");
    const boot = new EarlyGateway(options, key, initialHistory, location.href);
    onTestFinished(() => {
      boot.client.stop();
      history.replaceState(null, "", href);
      wsInstances.length = 0;
      vi.useRealTimers();
    });
    const socket = getLatestWebSocket();
    const frames = (method: string) =>
      socket.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.method === method);
    socket.emitOpen();
    socket.emitConnectChallenge({ nonce: "opening", ts: Date.now() });
    await boot.client.connectSent;
    socket.emitMessage(
      gatewaySuccessFrame(
        frames("connect")[0].id,
        gatewayHelloForMethods(["sessions.messages.subscribe"]),
      ),
    );
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const opening = frames("sessions.messages.subscribe")[0];
    expect(opening.params).toMatchObject({ key, initialHistory });
    expect(boot.adopt(options)).toBe(boot.client);
    const split = destination === "split";
    const settings = destination.startsWith("settings");
    const snapshot = { ok: true, payload: { messages: ["opening"] } };
    const reply = gatewaySuccessFrame(opening.id, { key, initialHistory: snapshot });
    const answered = destination === "settings after reply";
    if (answered) {
      socket.emitMessage(reply);
      await vi.advanceTimersByTimeAsync(0);
    }
    history.replaceState(null, "", settings ? "/settings" : "/chat/main/other");
    if (split) {
      patchSettings({
        chatSplitLayout: insertPane(singlePaneLayout("c1", "p1", key), "p1", other, "right"),
      });
    }
    const { navigation, mount, page } = createChatPageFixture(other);
    const { gateway } = createGatewayHarness(boot.client);
    const sessions = createTestSessionCapability(gateway);
    Object.assign(navigation.context, { sessions });
    Object.assign(navigation.context.gateway.snapshot, { client: boot.client, sessionKey: other });
    if (settings) {
      const shell = new ShellNavigationOwner({
        context: navigation.context,
        activeSessionKey: key,
        routeState: {},
        lastWorkspaceLocation: null,
        custodianMinimizeRequestId: 0,
        firstUse: false,
        lastConcreteRouteId: undefined,
        didConsiderNativeRouteRestore: true,
        settingsSearchQuery: "",
        closeNavDrawer: vi.fn(),
        ensureAgentsList: vi.fn(),
      });
      shell.updateRouteState({ routeId: "settings", committedRouteId: "chat" });
      await vi.advanceTimersByTimeAsync(0);
      expect(frames("sessions.messages.unsubscribe")).toHaveLength(0);
      shell.updateRouteState({ routeId: "settings", committedRouteId: "settings" });
    } else {
      await mount();
      expect(page.querySelectorAll("openclaw-chat-pane")).toHaveLength(split ? 2 : 1);
    }
    const peer = sessions.subscribeMessages(
      other,
      settings ? { mode: "narration" } : { initialHistory },
    );
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const next = frames("sessions.messages.subscribe")[1];
    expect(next.params.key).toBe(other);
    socket.emitMessage(gatewaySuccessFrame(next.id, { key: other }));
    await expect(peer).resolves.toMatchObject({ key: other });
    if (!answered) {
      socket.emitMessage(reply);
    }
    await vi.advanceTimersByTimeAsync(0);
    const releases = frames("sessions.messages.unsubscribe");
    if (split) {
      expect(releases).toHaveLength(0);
      expect((await sessions.subscribeMessages(key, { initialHistory })).initialHistory).toEqual(
        snapshot,
      );
    } else {
      expect(releases).toMatchObject([
        { params: { key, subscriptionId: opening.params.subscriptionId } },
      ]);
      socket.emitMessage(gatewaySuccessFrame(releases[0].id, {}));
      await vi.advanceTimersByTimeAsync(0);
      expect(
        takeEarlyGatewaySubscription(boot.client, key, { initialHistory }, () => true),
      ).toBeUndefined();
    }
    expect(frames("sessions.messages.subscribe")).toHaveLength(2);
    expect(socket.lastClose).toBeNull();
    expect(wsInstances).toHaveLength(1);
  },
);
