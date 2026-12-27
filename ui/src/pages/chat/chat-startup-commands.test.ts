/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { readChatSessionCommands } from "./chat-session-commands.ts";
import { refreshPageChat, retireChatMetadataRequests } from "./chat-state-refresh.ts";

const commands = ["bravo", "alpha"].map((name) => ({
  name,
  description: name,
  textAliases: [`/${name}`],
}));
const full = {
  messages: [],
  metadata: { commands },
  stateRevision: { commands: "one", pendingInputs: "queue", sessionInfo: "row" },
};
const match = { messages: [], metadata: {}, stateRevision: { commands: "one" } };

function chats(next: () => unknown) {
  const startup = vi.fn().mockReturnValueOnce(full).mockImplementation(next);
  const request = makeRequestMock({
    "chat.startup": startup,
    "sessions.messages.subscribe": async ({ key }: { key: string }) => ({
      key,
      initialHistory: { ok: true, payload: await startup() },
    }),
    "chat.metadata": { commands: [{ name: "current", description: "Current" }] },
  });
  const client = createTestGatewayClient(request);
  const hello = gatewayHelloForMethods([
    "chat.startup",
    "chat.metadata",
    "sessions.messages.subscribe",
  ]);
  const connection = { client, hello, connectionEpoch: 1 };
  let state: ReturnType<typeof createRefreshChatPane>["state"];
  const open = (key: string, bundled = false) => {
    if (state) {
      retireChatMetadataRequests(state);
    }
    const pane = createRefreshChatPane(connection.client);
    state = Object.assign(pane.state, connection, { sessionKey: key });
    onTestFinished(() => {
      retireChatMetadataRequests(pane.state);
      pane.state.sessions.dispose();
    });
    if (bundled) {
      void syncSelectedSessionMessageSubscription(state, { initialHistory: true });
    }
    return refreshPageChat(state, {
      startup: true,
      awaitHistory: true,
      deferBranches: true,
      scheduleScroll: false,
    });
  };
  const names = () => readChatSessionCommands(state)?.map((command) => command.name);
  return { client, connection, open, names, request, current: () => state };
}

it.each([false, true])(
  "confirms only the commands for an unvisited chat (bundled: %s)",
  async (bundled) => {
    const { open, names, request } = chats(() => match);
    await open("agent:main:first");
    const original = names();
    expect(original?.slice(-2)).toEqual(["bravo", "alpha"]);
    await open("agent:main:second", bundled);
    const method = bundled ? "sessions.messages.subscribe" : "chat.startup";
    const params = requestCalls(request, method).at(-1)?.[1];
    const expected = {
      knownState: { commands: "one" },
      limit: 8,
      maxBytes: 256 * 1024,
      toolResultMaxChars: 512,
    };
    expect(params).toMatchObject(bundled ? { initialHistory: expected } : expected);
    expect(names()).toEqual(original);
    expect(requestCalls(request, "chat.startup")).toHaveLength(bundled ? 1 : 2);
    expect(requestCalls(request, "chat.history")).toHaveLength(0);
    expect(requestCalls(request, "chat.metadata")).toHaveLength(0);
  },
);

it("offers confirmed commands from the saved destination after the connection cache is gone", async () => {
  const { open, current, client, request } = chats(() => ({
    ...match,
    metadata: {},
    messages: [{ role: "assistant", content: "Saved reply" }],
    sessionId: "saved",
    sessionInfo: { key: "agent:main:second", kind: "direct", sessionId: "saved", updatedAt: 1 },
    deltaCursor: "warm-cursor",
  }));
  await open("agent:main:first");
  await open("agent:main:second", true);
  invalidateChatMetadataStore(client);
  await refreshPageChat(current(), {
    startup: true,
    awaitHistory: true,
    deferBranches: true,
    scheduleScroll: false,
  });
  expect(requestCalls(request, "chat.startup").at(-1)?.[1]).toMatchObject({
    cursor: "warm-cursor",
    knownState: { commands: "one" },
  });
});

it("uses the new skill order when commands change during the opening request", async () => {
  const held = createDeferred<typeof full>();
  const { open, names, request } = chats(() => held.promise);
  await open("agent:main:first");
  const opening = open("agent:main:second");
  await vi.waitFor(() => expect(requestCalls(request, "chat.startup")).toHaveLength(2));
  expect(requestCalls(request, "chat.startup")[1]?.[1]).toHaveProperty(
    "knownState.commands",
    "one",
  );
  expect(names()).toBeUndefined();
  held.resolve({
    ...full,
    stateRevision: { ...full.stateRevision, commands: "two" },
    metadata: { commands: commands.toReversed() },
  });
  await opening;
  expect(names()?.slice(-2)).toEqual(["alpha", "bravo"]);
  expect(requestCalls(request, "chat.metadata")).toHaveLength(0);
});

it("accepts a replacement including an empty list instead of the offered revision", async () => {
  const { open, names, request } = chats(() => ({
    messages: [],
    metadata: { commands: [] },
    stateRevision: { commands: "empty" },
  }));
  await open("agent:main:first");
  await open("agent:main:second");
  expect(names()).not.toContain("alpha");
  await open("agent:main:third");
  expect(requestCalls(request, "chat.startup")[2]?.[1]).toMatchObject({
    knownState: { commands: "empty" },
  });
});

it("recovers only commands if the source disappears during subscription", async () => {
  const held = createDeferred<typeof match>();
  const { open, client, names, request } = chats(() => held.promise);
  await open("agent:main:first");
  const opening = open("agent:main:second", true);
  await vi.waitFor(() =>
    expect(requestCalls(request, "sessions.messages.subscribe")).toHaveLength(1),
  );
  invalidateChatMetadataStore(
    client,
    { agentId: "main", sessionKey: "agent:main:first" },
    undefined,
    "preserve",
  );
  held.resolve(match);
  await opening;
  await vi.waitFor(() => expect(names()).toContain("current"));
  expect(names()).not.toContain("alpha");
  expect(requestCalls(request, "chat.startup")).toHaveLength(1);
  expect(requestCalls(request, "chat.history")).toHaveLength(0);
  expect(requestCalls(request, "chat.metadata")).toHaveLength(1);
});

it("keeps a later selection when an older startup returns last", async () => {
  const held = createDeferred<typeof full>();
  const { open, names, request } = chats(
    vi
      .fn()
      .mockReturnValueOnce(held.promise)
      .mockReturnValue({
        messages: [],
        metadata: { commands: [] },
        stateRevision: { commands: "empty" },
      }),
  );
  await open("agent:main:first");
  const previous = open("agent:main:second");
  await vi.waitFor(() => expect(requestCalls(request, "chat.startup")).toHaveLength(2));
  await open("agent:main:third");
  held.resolve(full);
  await previous;
  expect(names()).not.toContain("alpha");
  await open("agent:main:fourth");
  expect(requestCalls(request, "chat.startup")[3]?.[1]).toHaveProperty(
    "knownState.commands",
    "empty",
  );
});

it.each(["agent", "epoch", "access", "capabilities", "client", "viewer"])(
  "does not offer commands across a change of %s",
  async (change) => {
    const { open, connection: state, request } = chats(() => full);
    await open("agent:main:first");
    if (change === "viewer") {
      state.hello.auth!.recoveryScope = "changed";
    }
    if (change === "epoch") {
      state.connectionEpoch++;
    }
    if (change === "client") {
      state.client = createTestGatewayClient(request);
    }
    if (change === "access") {
      state.hello!.auth!.scopes = ["operator.read"];
    }
    if (change === "capabilities") {
      state.hello!.features!.capabilities = ["other"];
    }
    await open(change === "agent" ? "agent:other:second" : "agent:main:second");
    expect(requestCalls(request, "chat.startup")[1]?.[1]).toHaveProperty("knownState", {});
  },
);
