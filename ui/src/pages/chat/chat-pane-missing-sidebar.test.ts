/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { mountSidebar } from "../../test-helpers/app-sidebar.ts";
import "../../test-helpers/app-sidebar-suite.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createGatewayBrowserClientFixture,
  createInitializationContext,
} from "./chat-application-context.test-support.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import {
  createPaneTestHost,
  getPaneTestRuntime,
  nativeHistoryMessage,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import "./chat-pane.tsx";

it.each(["missing", "denied"] as const)(
  "withdraws the displayed sidebar row after an older roster and a newer %s lookup",
  async (result) => {
    const key = "agent:main:sidebar-older-roster";
    const row = {
      key,
      agentId: "main",
      kind: "direct" as const,
      sessionId: "row-id",
      label: "Private saved row",
      updatedAt: 1,
    };
    const other = {
      key: "agent:main:sidebar-other",
      agentId: "main",
      kind: "direct" as const,
      sessionId: "other-id",
      label: "Unrelated saved row",
      updatedAt: 1,
    };
    const listing = createDeferred<ReturnType<typeof sessionsResult>>();
    const started = createDeferred();
    const lookup = createDeferred<{ session: null }>();
    const client = createGatewayBrowserClientFixture({
      request: (method) => {
        if (method === "sessions.list") {
          started.resolve();
          return listing.promise;
        }
        return new Promise(() => {});
      },
    });
    const pane = createPaneTestHost(
      "openclaw-chat-runtime-test",
      ChatPaneRuntime,
    ) as unknown as TestChatPane;
    const cleanup: { provider?: Awaited<ReturnType<typeof mountSidebar>>["provider"] } = {};
    onTestFinished(() => {
      listing.resolve(sessionsResult([]));
      lookup.resolve({ session: null });
      cleanup.provider?.remove();
      pane.disconnectedCallback();
    });
    pane.sessionKey = key;
    pane.context = createInitializationContext(client);
    pane.context.gateway.snapshot.hello = gatewayHelloForMethods([
      "chat.history",
      "sessions.list",
      "sessions.describe",
    ]);
    vi.spyOn(pane.context.sessions, "listBranches").mockResolvedValue([]);
    let state = pane.state;
    const stop = new Error("stop after attach");
    vi.spyOn(pane.chatState, "attach").mockImplementation((attached) => {
      state = attached;
      throw stop;
    });
    expect(() => getPaneTestRuntime(pane).start()).toThrow(stop);
    state.currentSessionId = row.sessionId;
    state.chatMessages = [nativeHistoryMessage(1, "private transcript")];
    state.chatMessage = "unsent draft";
    state.connected = true;
    const sessions = pane.context.sessions;
    vi.spyOn(sessions, "describe").mockReturnValueOnce(lookup.promise);
    const early = sessions.refresh({ agentId: "main" });
    await started.promise;
    const mounted = await mountSidebar(pane.context.gateway, sessions, "panel", makeBootRoster());
    cleanup.provider = mounted.provider;
    const { sidebar } = mounted;
    pane.presented = true;
    pane.synchronizeSessionObservation();
    listing.resolve(sessionsResult([row, other]));
    await early;
    await waitForSolid(() =>
      expect(sidebar.querySelector(`[data-session-key="${key}"]`)?.textContent).toContain(
        "Private saved row",
      ),
    );
    expect(sidebar.querySelector(`[data-session-key="${other.key}"]`)?.textContent).toContain(
      "Unrelated saved row",
    );
    if (result === "denied") {
      const error = new GatewayRequestError({ code: "FORBIDDEN", message: "No access" });
      lookup.reject(error);
      await expect(lookup.promise).rejects.toBe(error);
    } else {
      lookup.resolve({ session: null });
      await lookup.promise;
    }
    await waitForSolid(() => {
      expect(sidebar.querySelector(`[data-session-key="${key}"]`)).toBeNull();
      expect(sidebar.querySelector(`[data-session-key="${other.key}"]`)?.textContent).toContain(
        "Unrelated saved row",
      );
    });
    expect(state.chatMessage).toBe("unsent draft");
  },
);
