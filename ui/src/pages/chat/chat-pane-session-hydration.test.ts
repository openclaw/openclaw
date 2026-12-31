/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD } from "../../../../src/gateway/control-ui-contract.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createFrameClock } from "../../test-helpers/animation-frame-clock.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { setChatHistoryLoad } from "./chat-history-state.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import type { AfterCommitEffect } from "./render-lifecycle.ts";

function createSecondaryHydrationPane(scopes = ["operator.admin"]) {
  const secondaryResponse = new Promise<never>(() => {});
  const request = vi.fn((_method: string, _params?: unknown) => secondaryResponse);
  const listBranches = vi.fn(() => secondaryResponse);
  const patch = vi.fn().mockResolvedValue({});
  const sessions = {
    capturePullRequestEpoch: vi.fn(() => ({})),
    listBranches,
    patch,
    setPullRequestSummary: vi.fn(),
  } as unknown as SessionCapability;
  const { pane, state } = createTestChatPane({
    client: { request } as unknown as GatewayBrowserClient,
    sessions,
  });
  state.assistantAgentId = "main";
  state.sessionKey = "agent:work:current";
  pane.context.gateway.snapshot.hello = gatewayHelloForMethods(
    [
      SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
      "session.discussion.info",
      "sessions.patch",
      "system.info",
    ],
    scopes,
  );
  const commitEffects: AfterCommitEffect[] = [];
  const afterCommit = (effect: AfterCommitEffect) => {
    commitEffects.push(effect);
    return () => undefined;
  };
  state.renderLifecycle = { afterCommit };
  const framesClock = createFrameClock();
  const frames = framesClock.frames;

  vi.spyOn(window, "requestAnimationFrame").mockImplementation(framesClock.request);
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(framesClock.cancel);
  const paintFrame = async () => {
    const callbacks = [...frames.values()];
    frames.clear();
    expect(callbacks.length, "queued animation frames").toBeGreaterThan(0);
    callbacks.forEach((callback) => callback(0));
  };
  const deferTranscript = () => {
    const transcript = deferred<boolean>();
    pane.deferSessionHydrationUntilTranscript(state.sessionKey, transcript.promise);
    return async (committed = true) => {
      if (committed) {
        const client = state.client;
        if (!client) {
          throw new Error("Hydration fixture requires a connected client");
        }
        state.currentSessionId = "hydration-session";
        setChatHistoryLoad(state, {
          phase: "committed",
          sessions: state.sessions,
          client,
          connectionEpoch: state.connectionEpoch,
          sessionKey: state.sessionKey,
          requestAgentId: undefined,
          sessionInfo: { key: state.sessionKey, sessionId: state.currentSessionId, kind: "direct" },
        });
      }
      transcript.resolve(committed);
      await transcript.promise;
      await Promise.resolve();
    };
  };
  const expectNoSecondaryReads = () => {
    expect(request).not.toHaveBeenCalled();
    expect(listBranches).not.toHaveBeenCalled();
  };
  return {
    commitEffects,
    pane,
    patch,
    request,
    listBranches,
    state,
    deferTranscript,
    expectNoSecondaryReads,
    paintFrame,
    commit: () => {
      const complete = vi.fn();
      commitEffects[0]!(complete);
      return complete;
    },
  };
}

afterEach(() => vi.restoreAllMocks());

it.each([true, false])("uses the new marker after reconnect (unread: %s)", async (unread) => {
  const f = createSecondaryHydrationPane();
  const bootstrap = f.pane.context.connectionBootstrap;
  const { sessionKey, client } = f.state;
  bootstrap.setForegroundRoute(sessionKey);
  bootstrap.setForegroundPane(f.pane, { sessionKey, client, ready: true, replyRunId: () => "run" });
  bootstrap.prioritizeReconnect(client!);
  await f.deferTranscript()();
  f.commit();
  await f.paintFrame();
  await f.paintFrame();
  const row = { key: sessionKey, kind: "direct", updatedAt: 1, unread: true } as const;
  f.pane.markSessionRead({ ...row, unread });
  expect(f.patch).not.toHaveBeenCalled();
  f.state.sessionsResult = sessionsResult([{ ...row, updatedAt: 2, markedUnreadAt: 2 }]);
  bootstrap.setForegroundPane(f.pane, null);
  await Promise.resolve();
  f.commitEffects[1]!(vi.fn());
  await f.paintFrame();
  await f.paintFrame();
  expect(f.patch).toHaveBeenCalledExactlyOnceWith(
    sessionKey,
    { unread: false },
    { agentId: "work", expectedMarkedUnreadAt: 2 },
  );
});

it("skips branch listing for a session-only connection after transcript paint", async () => {
  const f = createSecondaryHydrationPane(["operator.sessions.write"]);
  await f.deferTranscript()();
  f.commit();
  await f.paintFrame();
  await f.paintFrame();
  expect(f.listBranches).not.toHaveBeenCalled();
});

it.each([
  [false, true],
  [true, true],
  [true, false],
])("paint-gated hydration: returning=%s committed=%s", async (returning, committed) => {
  const f = createSecondaryHydrationPane();
  if (returning) {
    f.state.sessionsResult = {
      sessions: [{ key: f.state.sessionKey, kind: "direct", updatedAt: 20, unread: true }],
    } as never;
    f.pane.presented = false;
  }
  const commitTranscript = f.deferTranscript();
  if (returning) {
    f.pane.presented = true;
  }
  const expectPending = () => {
    expect(f.patch).not.toHaveBeenCalled();
    if (!returning) {
      f.expectNoSecondaryReads();
    }
  };
  expectPending();
  await commitTranscript(committed);
  expect(f.commitEffects).toHaveLength(1);
  expectPending();
  const complete = f.commit();
  for (const step of [() => Promise.resolve(), f.paintFrame]) {
    await step();
    expectPending();
    expect(complete).not.toHaveBeenCalled();
  }
  await f.paintFrame();
  expect(f.patch).toHaveBeenCalledTimes(Number(returning && committed));
  if (!returning) {
    expect(f.listBranches).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledWith("session.discussion.info", expect.anything());
  }
  expect(complete).toHaveBeenCalledOnce();
});

it("drops a previous session's deferred hydration before it reaches commit", async () => {
  const f = createSecondaryHydrationPane();
  const commitPrevious = f.deferTranscript();
  f.state.sessionKey = "agent:main:current-2";
  const commitCurrent = f.deferTranscript();

  await commitPrevious();
  expect(f.commitEffects).toHaveLength(0);

  await commitCurrent();
  expect(f.commitEffects).toHaveLength(1);
});

it("drops secondary work when the session changes between commit and paint", async () => {
  const f = createSecondaryHydrationPane();
  await f.deferTranscript()();

  const complete = f.commit();
  void f.paintFrame();
  f.state.sessionKey = "agent:work:replacement";
  await f.paintFrame();

  f.expectNoSecondaryReads();
  expect(f.patch).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledOnce();
});

it("resumes deferred discussion hydration when a retained pane returns", async () => {
  const f = createSecondaryHydrationPane();
  const commitTranscript = f.deferTranscript();
  f.pane.presented = false;
  await commitTranscript();

  expect(f.commitEffects).toHaveLength(0);
  expect(f.request).not.toHaveBeenCalled();

  f.pane.presented = true;
  expect(f.commitEffects).toHaveLength(1);
  f.commit();
  expect(f.request).not.toHaveBeenCalledWith("session.discussion.info", expect.anything());
  void f.paintFrame();
  await f.paintFrame();

  expect(f.request).toHaveBeenCalledWith("session.discussion.info", expect.anything());
});

it.each(["reply", "cap", "replacement"] as const)(
  "resumes the deferred details on return, for the same session only (%s)",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const bootstrap = createConnectionBootstrapCoordinator();
    try {
      const f = createSecondaryHydrationPane();
      const { sessionKey, client } = f.state;
      if (!client) {
        throw new Error("Missing hydration client");
      }
      let run: string | undefined = "foreground";
      bootstrap.setForegroundRoute(sessionKey);
      bootstrap.setForegroundPane(f.pane, {
        sessionKey,
        client,
        ready: true,
        replyRunId: () => run,
      });
      bootstrap.prioritizeReconnect(client);
      await f.deferTranscript()();
      f.commit();
      await f.paintFrame();
      await f.paintFrame();
      const reads = (method: string) =>
        f.request.mock.calls.filter(([name]) => name === method).length;
      const details = () => [reads("session.discussion.info"), reads("system.info")];
      expect(details()).toEqual([0, 0]);
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      f.pane.presented = false;
      if (outcome === "cap") {
        await vi.advanceTimersByTimeAsync(120_000);
      } else {
        run = undefined;
        bootstrap.reconcileReply(f.pane);
        await Promise.resolve();
      }
      expect(details()).toEqual([0, 0]);
      if (outcome === "replacement") {
        f.state.sessionKey = "agent:work:another";
      }
      visibility.mockReturnValue("visible");
      f.pane.presented = true;
      if (outcome === "replacement") {
        expect(f.commitEffects).toHaveLength(1);
        expect(details()).toEqual([0, 0]);
        return;
      }
      expect(f.commitEffects).toHaveLength(2);
      f.commitEffects[1]!(vi.fn());
      await f.paintFrame();
      await f.paintFrame();
      expect(details()).toEqual([1, 1]);
    } finally {
      bootstrap.reset();
      vi.useRealTimers();
    }
  },
);
