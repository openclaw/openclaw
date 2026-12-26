/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD } from "../../../../src/gateway/control-ui-contract.js";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { emptyBoardSnapshot } from "../../lib/board/provider-helpers.ts";
import { sessionPullRequestsForGateway } from "../../lib/session-pull-requests.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createMountedPanes, refreshPane } from "./chat-pane-mounted.test-support.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";

const details = [
  "board.get",
  "session.reactions.list",
  "sessions.github.options",
  "session.members.listEvidence",
  "progressCard.get",
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
];

it("supplies roster identity before transcript hydration and keeps both identity observations", () => {
  const { pane, state } = createTestChatPane();
  state.currentSessionId = undefined;
  state.sessionsResult = sessionsResult(
    [
      {
        key: state.sessionKey,
        kind: "direct",
        sessionId: "roster-session",
        updatedAt: 1,
        hasActiveRun: true,
        activeRunIds: ["roster-run"],
      },
    ],
    0,
  );
  const bootstrap = pane.context.connectionBootstrap;
  const setPane = vi.spyOn(bootstrap, "setForegroundPane");
  bootstrap.setForegroundRoute(state.sessionKey);
  pane.active = false;
  pane.presented = false;
  pane.active = true;
  pane.presented = true;
  const captured = setPane.mock.calls.findLast(([, value]) => value?.replyHost === state)?.[1];
  expect(captured?.replyScope?.()).toMatchObject({
    sessionId: "roster-session",
    rosterSessionId: "roster-session",
  });
  state.currentSessionId = "hydrated-session";
  expect(captured?.replyScope?.()).toMatchObject({
    sessionId: "hydrated-session",
    rosterSessionId: "roster-session",
  });
});

it("reconciles a held reply when the selected roster row mutates in place", () => {
  const { pane, state, sessions } = createTestChatPane();
  const row = {
    key: state.sessionKey,
    kind: "direct" as const,
    sessionId: "original",
    updatedAt: 1,
    status: "running" as const,
    hasActiveRun: true,
    activeRunIds: ["old-run"],
  };
  const result = sessionsResult([row], 0);
  Object.assign(sessions.presentation, { result, agentId: "main" });
  state.sessionsResult = result;
  pane.active = true;
  pane.presented = true;
  const client = state.client!;
  const bootstrap = pane.context.connectionBootstrap;
  bootstrap.setForegroundRoute(state.sessionKey);
  bootstrap.setForegroundPane(
    {},
    {
      sessionKey: state.sessionKey,
      client,
      ready: true,
      replyRunId: () => "old-run",
    },
  );
  bootstrap.prioritizeReconnect(client);
  expect(pendingReconnectReply(client)).toBeDefined();
  const setPane = vi.spyOn(bootstrap, "setForegroundPane");
  row.sessionId = "replacement";
  pane.applySessionsState(sessions.state);
  expect(setPane).toHaveBeenCalled();
});

it("keeps a plain conversation off PR updates until Details opens", async () => {
  const { key, pane, requests, subscriptions } = connectDetails();
  await refreshPane(pane);
  await waitForSolid(() => {
    expect(requests).toContain("session.reactions.list");
    expect(pane.transcriptReady).toBe(true);
    expect(pane.deferredSessionHydration).toBeNull();
  });
  pane.presented = false;
  pane.presented = true;
  await Promise.resolve();
  expect(subscriptions).toEqual([]);
  const header = pane.render().layout?.header?.header.header;
  header?.onOpenDetails?.(pane.element);
  await waitForSolid(() => expect(subscriptions).toEqual([{ sessionKeys: [key] }]));
  header?.onOpenDetails?.(pane.element);
  pane.presented = false;
  await waitForSolid(() =>
    expect(subscriptions).toEqual([{ sessionKeys: [key] }, { sessionKeys: [] }]),
  );
});

function connectDetails() {
  const style = document.documentElement.style.cssText;
  onTestFinished(() => {
    document.documentElement.style.cssText = style;
  });
  const key = "agent:main:current";
  const row = {
    key,
    agentId: "main",
    kind: "direct",
    sessionId: "current",
    updatedAt: 1,
    sharingRole: "owner",
    visibility: "shared",
  } as const;
  const { context, mount } = createMountedPanes([row]);
  const { gateway, connectionBootstrap: bootstrap } = context;
  const original = gateway.snapshot.client!;
  const requests: string[] = [];
  const subscriptions: unknown[] = [];
  const client = createTestGatewayClient((method, params, options) => {
    requests.push(method);
    switch (method) {
      case SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD:
        subscriptions.push(params);
        return { subscribed: true };
      case "session.members.listEvidence":
        return { sessionKey: key, members: [], identities: [] };
      case "board.get":
        return emptyBoardSnapshot(key);
      case "session.reactions.list":
        return { sessionId: row.sessionId, reactions: {} };
      case "progressCard.get":
        return { card: null };
      default:
        return original.request(method, params, options);
    }
  });
  const connected = {
    ...gateway.snapshot,
    client,
    hello: gatewayHelloForMethods([
      ...details,
      "sessions.github.publish",
      "sessions.patch",
      "desktop.observe",
    ]),
  };
  Object.assign(gateway.snapshot, connected);
  const pane = mount(key);
  return { pane, key, gateway, requests, subscriptions, client, connected, bootstrap, row };
}

async function reconnect() {
  const { pane, key, gateway, requests, client, connected, bootstrap, row } = connectDetails();
  const store = sessionPullRequestsForGateway(gateway);
  const sidebar = {};
  store.watch(sidebar, [key], { passive: true });
  onTestFinished(() => store.unwatch(sidebar));
  await refreshPane(pane);
  const reads = () => requests.filter((method) => details.includes(method));
  await waitForSolid(() => expect(reads()).toEqual(expect.arrayContaining(details)));
  pane.applyGatewaySnapshot({ ...connected, phase: "reconnecting", hello: null });
  requests.length = 0;
  const owner = {};
  let runId = "run";
  let ownerKey = "original";
  let sessionId: string = row.sessionId;
  bootstrap.setForegroundRoute(key);
  bootstrap.setForegroundPane(owner, {
    sessionKey: key,
    client,
    ready: true,
    replyHost: pane.state,
    replyRunId: () => runId,
    replyScope: () => ({ ownerKey, sessionId }),
  });
  bootstrap.prioritizeReconnect(client);
  pane.applyGatewaySnapshot(connected);
  await waitForSolid(() => {
    expect(requests).toContain("sessions.messages.subscribe");
    expect(pane.transcriptReady).toBe(true);
    expect(pane.deferredSessionHydration).toBeNull();
  });
  expect(pendingReconnectReply(client)).toBeDefined();
  return {
    pane,
    reads,
    client,
    disconnect: () =>
      pane.applyGatewaySnapshot({ ...connected, phase: "reconnecting", hello: null }),
    followUp: (change: string) => {
      if (change === "new account") {
        ownerKey = "other";
      } else if (change === "replacement session") {
        sessionId = "replacement";
      } else if (change === "later independent turn") {
        runId = "";
        bootstrap.reconcileReply(owner);
      }
      runId = "follow-up";
      bootstrap.reconcileReply(owner);
      bootstrap.prioritizeReconnect(client);
    },
    release: () => bootstrap.setForegroundPane(owner, null),
    retire: () => store.unwatch(sidebar),
  };
}

it("reconnects the transcript before refreshing mounted conversation details", async () => {
  const { reads, release } = await reconnect();
  expect(reads()).toEqual([]);
  release();
  await waitForSolid(() => expect(reads().toSorted()).toEqual(details.toSorted()));
});

it("admits an explicit Details open without releasing the pending reply", async () => {
  const { pane, reads, client, release } = await reconnect();
  const header = pane.render().layout?.header?.header.header;
  header?.onOpenDetails?.(pane.element);
  await waitForSolid(() =>
    expect(reads().toSorted()).toEqual(
      details.filter((method) => method !== "session.reactions.list").toSorted(),
    ),
  );
  expect(pendingReconnectReply(client)).toBeDefined();
  release();
  await waitForSolid(() => expect(reads().toSorted()).toEqual(details.toSorted()));
});

it.each([
  "same conversation",
  "new account",
  "replacement session",
  "later independent turn",
] as const)(
  "keeps explicit Details demand only for a continuous reply handoff: %s",
  async (change) => {
    const { pane, reads, client, release, followUp } = await reconnect();
    const header = pane.render().layout?.header?.header.header;
    expect(pane.readProgressCardScope().deferred).toBe(true);
    header?.onOpenDetails?.(pane.element);
    await waitForSolid(() => expect(reads()).toContain("progressCard.get"));
    expect(pane.readProgressCardScope().options.admitAutomaticRead()).toBe(true);
    const first = pendingReconnectReply(client);
    followUp(change);
    expect(pendingReconnectReply(client)).toBeDefined();
    expect(pendingReconnectReply(client)).not.toBe(first);
    expect(pane.readProgressCardScope().options.admitAutomaticRead()).toBe(
      change === "same conversation",
    );
    release();
    await first;
  },
);

it("discards a superseded connection's pending detail reads", async () => {
  const { client, disconnect, reads } = await reconnect();
  const pending = pendingReconnectReply(client);
  disconnect();
  await expect(pending).resolves.toBe(false);
  expect(reads()).toEqual([]);
});

it("drops deferred reads when both the pane and sidebar retire", async () => {
  const { pane, reads, client, release, retire } = await reconnect();
  const pending = pendingReconnectReply(client);
  pane.disconnectedCallback();
  retire();
  release();
  await pending;
  await Promise.resolve();
  expect(reads()).toEqual([]);
});
