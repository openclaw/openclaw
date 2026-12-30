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
import {
  refreshPageChat,
  resumeChatMetadata,
  retireChatMetadataRequests,
} from "./chat-state-refresh.ts";

const commands = ["bravo", "alpha"].map((name) => ({
  name,
  description: name,
  textAliases: [`/${name}`],
}));
const full = { messages: [], metadata: { commands }, stateRevision: { commands: "one" } };
const match = { messages: [], metadata: {}, stateRevision: { commands: "one" } };

function chats(next: () => unknown) {
  const startup = vi.fn().mockReturnValueOnce(full).mockImplementation(next);
  const request = makeRequestMock({
    "chat.startup": startup,
    "sessions.messages.subscribe": async ({ key }: { key: string }) => ({
      key,
      initialHistory: { ok: true, payload: await startup() },
    }),
    "chat.metadata": {
      commands: [{ name: "current", description: "Current" }],
      revision: "recovered",
    },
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

it.each([false, true])("reuses commands in another chat (bundled: %s)", async (bundled) => {
  const { open, names, request } = chats(() => match);
  await open("agent:main:first");
  const original = names();
  expect(original?.slice(-2)).toEqual(["bravo", "alpha"]);
  await open("agent:main:second", bundled);
  const method = bundled ? "sessions.messages.subscribe" : "chat.startup";
  const expected = { knownState: { commands: "one" } };
  expect(requestCalls(request, method).at(-1)?.[1]).toMatchObject(
    bundled ? { initialHistory: expected } : expected,
  );
  expect(names()).toEqual(original);
  expect(requestCalls(request, "chat.metadata")).toHaveLength(0);
});

it("asks for the conversation before the model list", async () => {
  const held = createDeferred<typeof full>();
  const { open, current, request } = chats(() => held.promise);
  await open("agent:main:first");
  await vi.waitFor(() => expect(requestCalls(request, "models.list")).toHaveLength(1));
  const opening = open("agent:main:second");
  await vi.waitFor(() => expect(requestCalls(request, "chat.startup")).toHaveLength(2));
  resumeChatMetadata(current());
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(requestCalls(request, "models.list")).toHaveLength(1);
  expect(current().chatModelsLoading).toBe(true);
  held.resolve(full);
  await opening;
  await vi.waitFor(() => expect(requestCalls(request, "models.list")).toHaveLength(2));
  await vi.waitFor(() => expect(current().chatModelsLoading).toBe(false));
});

it("recovers commands if the reused list expires during the opening", async () => {
  const held = createDeferred<typeof match>();
  const { open, client, names, request } = chats(() => held.promise);
  await open("agent:main:first");
  const opening = open("agent:main:second");
  await vi.waitFor(() => expect(requestCalls(request, "chat.startup")).toHaveLength(2));
  invalidateChatMetadataStore(client);
  held.resolve(match);
  await opening;
  await vi.waitFor(() => expect(names()).toContain("current"));
  expect(names()).not.toContain("alpha");
});

it.each(["agent", "access", "viewer"])(
  "does not offer commands across a change of %s",
  async (change) => {
    const { open, connection: state, request } = chats(() => full);
    await open("agent:main:first");
    if (change === "viewer") {
      state.hello.auth!.recoveryScope = "changed";
    }
    if (change === "access") {
      state.hello!.auth!.scopes = ["operator.read"];
    }
    await open(change === "agent" ? "agent:other:second" : "agent:main:second");
    expect(requestCalls(request, "chat.startup")[1]?.[1]).toHaveProperty("knownState", {});
  },
);
