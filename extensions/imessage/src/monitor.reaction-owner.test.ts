import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import * as runtimeConfig from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as bindings from "openclaw/plugin-sdk/session-binding-runtime";
import {
  drainSystemEventEntries,
  peekSystemEventEntries,
} from "openclaw/plugin-sdk/system-event-runtime";
import { resetSystemEventsForTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, expect, it, vi } from "vitest";
import { IMessageRpcClient, type createIMessageRpcClient } from "./client.js";
import { createChatDbMessage } from "./monitor.last-route.test-support.js";
import { createIMessageDurableIngress } from "./monitor/ingress.js";
import { monitorIMessageProvider } from "./monitor/monitor-provider.js";
import { getIMessageRuntime } from "./runtime.js";
import { installIMessageStateRuntimeForTest } from "./test-support/runtime.js";

vi.mock("./monitor/ingress.js", { spy: true });
const createClient = vi.hoisted(() => vi.fn<typeof createIMessageRpcClient>());
vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createIMessageRpcClient: createClient,
}));
vi.mock("openclaw/plugin-sdk/transport-ready-runtime", () => ({
  waitForTransportReady: vi.fn(async () => {}),
}));
afterEach(() => {
  vi.restoreAllMocks();
  resetSystemEventsForTest();
  runtimeConfig.clearRuntimeConfigSnapshot();
  bindings.testing.resetSessionBindingAdaptersForTests();
});

it("keeps a watched reaction on the runtime-bound global owner's queue", async () => {
  installIMessageStateRuntimeForTest();
  resetSystemEventsForTest();
  bindings.testing.resetSessionBindingAdaptersForTests();
  const sender = "+15550001111";
  const cfg = {
    agents: { entries: { main: {}, research: {} } },
    bindings: [{ agentId: "main", match: { channel: "imessage", accountId: "default" } }],
    channels: {
      imessage: {
        dmPolicy: "allowlist" as const,
        allowFrom: [sender],
        reactionNotifications: "all" as const,
      },
    },
  };
  runtimeConfig.setRuntimeConfigSnapshot(cfg);
  const binding = {
    bindingId: "reaction-owner",
    targetSessionKey: "global",
    targetKind: "session" as const,
    conversation: { channel: "imessage", accountId: "default", conversationId: sender },
    status: "active" as const,
    boundAt: 1,
    metadata: { agentId: "research" },
  };
  bindings.registerSessionBindingAdapter({
    ...binding.conversation,
    listBySession: () => [binding],
    resolveByConversation: () => binding,
  });
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  const message = {
    ...createChatDbMessage(83, "reaction-owner-83", ""),
    chat_id: 123,
    is_reaction: true,
    reaction_emoji: "👍",
    reacted_to_guid: "bot-reply",
  };
  const queue = getIMessageRuntime().state.openChannelIngressQueue({ accountId: "default" });
  const ownerKey = "agent:research:global";
  let disconnected = false;
  createClient.mockImplementation(async (options) => {
    const client = new IMessageRpcClient(options);
    vi.spyOn(client, "request").mockResolvedValue({ subscription: 1 });
    vi.spyOn(client, "waitForClose").mockImplementation(async () => {
      const ingress = vi.mocked(createIMessageDurableIngress).mock.results.at(-1);
      if (ingress?.type !== "return") {
        throw new Error("Expected the iMessage ingress owner");
      }
      if (!disconnected) {
        // Drop the watch immediately after the real queue accepts the event,
        // before the handler has returned to settle the ingress claim.
        runtime.log.mockImplementation(() => {
          if (!disconnected && peekSystemEventEntries(ownerKey).length) {
            disconnected = true;
            options?.onClose?.();
          }
        });
      }
      // Replay the same GUID to prove a completed reaction kept its tombstone.
      options?.onNotification?.({ method: "message", params: { message } });
      await ingress.value.waitForIdle();
    });
    return client;
  });

  const watch = () =>
    monitorIMessageProvider({
      channelRuntime: createPluginRuntimeMock().channel,
      scheduler: createTestPluginServiceScheduler(),
      config: cfg,
      runtime,
    });

  await watch();
  expect(disconnected).toBe(true);
  expect(runtime.error).not.toHaveBeenCalled();
  expect(await queue.listClaims()).toEqual([]);
  expect(await queue.listPending({ limit: "all" })).toEqual([]);
  expect(drainSystemEventEntries(ownerKey)).toEqual([
    expect.objectContaining({ text: `iMessage reaction added: 👍 by ${sender} on msg bot-reply` }),
  ]);
  expect(peekSystemEventEntries("agent:main:global")).toEqual([]);
  expect(binding.targetSessionKey).toBe("global");
  await watch();
  expect(peekSystemEventEntries(ownerKey)).toEqual([]);
  expect(runtime.error).not.toHaveBeenCalled();
});
