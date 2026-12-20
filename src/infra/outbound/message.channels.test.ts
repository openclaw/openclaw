import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
  retainGatewayResponsePayload,
} from "../../../packages/gateway-client/src/protocol-request.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { notifyPairingApproved } from "../../channels/plugins/pairing.js";
import type { ChannelOutboundAdapter, ChannelPlugin } from "../../channels/plugins/types.public.js";
import { pinRuntimePaths } from "../../config/paths.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { GatewayTransportError } from "../../gateway/transport-error.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";
import { drainPendingDeliveriesCore } from "./delivery-queue-recovery.js";
import { readQueuedEntries } from "./delivery-queue.test-helpers.js";
import type { OutboundMessageGatewayOptionsInput } from "./message-gateway-options.js";

function registerPlugin(
  id: string,
  outbound: ChannelOutboundAdapter,
  aliases: string[] = [],
  options: Omit<Parameters<typeof createChannelTestPluginBase>[0], "id"> = {},
) {
  const base = createChannelTestPluginBase({ id, ...options });
  const plugin: ChannelPlugin = { ...base, meta: { ...base.meta, aliases }, outbound };
  setActivePluginRegistry(createTestRegistry([{ pluginId: id, source: "test", plugin }]));
}

const callGatewayMock = vi.fn();
// mock-isolation: Captures Gateway RPCs; the real transport-error guard classifies timeouts.
vi.mock("../../gateway/call.js", async (importOriginal) => ({
  isImplicitLocalGatewayTarget: (await importOriginal<typeof import("../../gateway/call.js")>())
    .isImplicitLocalGatewayTarget,
  callGateway: (...args: unknown[]) => callGatewayMock(...args),
  callGatewayLeastPrivilege: (...args: unknown[]) => callGatewayMock(...args),
  isGatewayTransportError: (await import("../../gateway/transport-error.js"))
    .isGatewayTransportError,
  randomIdempotencyKey: () => "idem-1",
}));

let sendMessage: typeof import("./message.js").sendMessage;
let sendPoll: typeof import("./message.js").sendPoll;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

beforeAll(async () => {
  ({ sendMessage, sendPoll } = await import("./message.js"));
});

beforeEach(() => {
  callGatewayMock.mockClear();
  setActivePluginRegistry(emptyRegistry);
});

afterEach(() => {
  resetGlobalHookRunner();
  setActivePluginRegistry(emptyRegistry);
});

function gatewayCall() {
  const [call] = callGatewayMock.mock.calls;
  if (!call) {
    throw new Error("expected gateway call");
  }
  const [arg] = call;
  if (typeof arg !== "object" || arg === null || Array.isArray(arg)) {
    throw new Error("expected gateway call input to be an object");
  }
  return arg as {
    url?: string;
    token?: string;
    timeoutMs?: number;
    params?: Record<string, unknown>;
  };
}

function sendThreadMessage(params: Partial<Parameters<typeof sendMessage>[0]> = {}) {
  return sendMessage({
    cfg: {},
    to: "channel:town-square",
    channel: "threadchat",
    content: "hi",
    ...params,
  });
}

function sendDemoPoll(params: Partial<Parameters<typeof sendPoll>[0]> = {}) {
  return sendPoll({
    cfg: {},
    to: "conversation:demo-target",
    channel: "Workspace-Chat",
    question: "Lunch?",
    options: ["Pizza", "Sushi"],
    ...params,
  });
}

it.each([
  { gatewayOwnedDelivery: false, suppress: false },
  { gatewayOwnedDelivery: true, suppress: false },
  { gatewayOwnedDelivery: true, suppress: true },
])(
  "notifies an approved WhatsApp sender (Gateway owned: $gatewayOwnedDelivery, suppressed: $suppress)",
  async ({ gatewayOwnedDelivery, suppress }) => {
    const sendText = vi.fn(async () => ({ channel: "whatsapp", messageId: "approval-1" }));
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({ id: "whatsapp" }),
      pairing: { idLabel: "whatsappSenderId" },
      outbound: { deliveryMode: "gateway", sendText },
    };
    const registry = createTestRegistry([{ pluginId: "whatsapp", source: "test", plugin }]);
    if (suppress) {
      addTestHook({
        registry,
        pluginId: "whatsapp",
        hookName: "message_sending",
        handler: () => ({ cancel: true }),
      });
    }
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
    const stateDir = tempDirs.make("pairing-notification-");
    try {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
        pinRuntimePaths();
        const notification = notifyPairingApproved({
          channelId: "whatsapp",
          id: "+15551234567",
          cfg: {},
          accountId: "work",
          meta: { accountId: "work", name: "Private name", code: "SECRET12" },
          gatewayOwnedDelivery,
        });
        if (suppress) {
          await expect(notification).rejects.toThrow("notification was suppressed");
          expect(sendText).not.toHaveBeenCalled();
          expect(callGatewayMock).not.toHaveBeenCalled();
          return;
        }
        await notification;
        const expected = {
          accountId: "work",
          to: "+15551234567",
          [gatewayOwnedDelivery ? "text" : "message"]:
            "✅ OpenClaw access approved. Send a message to start chatting.",
        };
        if (gatewayOwnedDelivery) {
          expect(sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(expected));
          expect(callGatewayMock).not.toHaveBeenCalled();
        } else {
          expect(gatewayCall()).toMatchObject({ method: "send", params: expected });
          expect(callGatewayMock).toHaveBeenCalledOnce();
          expect(sendText).not.toHaveBeenCalled();
        }
        expect(JSON.stringify([sendText.mock.calls, callGatewayMock.mock.calls])).not.toMatch(
          /Private name|SECRET12/,
        );
      });
    } finally {
      pinRuntimePaths();
    }
  },
);

it("keeps ephemeral-authority sends out of recovery after revocation", async () => {
  const stateDir = tempDirs.make("openclaw-live-only-delivery-");
  try {
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      pinRuntimePaths();
      let authorityActive = true;
      const sendText = vi.fn(async (ctx: { onPlatformSendDispatch?: () => Promise<void> }) => {
        await ctx.onPlatformSendDispatch?.();
        return { channel: "threadchat", messageId: "live-only-1" };
      });
      registerPlugin("threadchat", { deliveryMode: "direct", sendText });
      const onDeliveryIntent = vi.fn(() => {
        throw new Error("simulated crash after queue persistence");
      });

      await sendThreadMessage({
        content: "live only",
        skipQueue: true,
        onDeliveryIntent,
        onPlatformSendDispatch: async () => {
          if (!authorityActive) {
            throw new Error("delivery authority revoked");
          }
        },
      });
      expect(onDeliveryIntent).not.toHaveBeenCalled();
      expect(sendText).toHaveBeenCalledOnce();

      authorityActive = false;
      const recoveredDelivery = vi.fn(async () => []);
      await drainPendingDeliveriesCore({
        drainKey: `live-only-${stateDir}`,
        logLabel: "Live-only delivery test",
        cfg: {},
        stateDir,
        deliver: recoveredDelivery,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        selectEntry: () => ({ match: true, bypassBackoff: true }),
      });
      expect(recoveredDelivery).not.toHaveBeenCalled();
    });
  } finally {
    pinRuntimePaths();
  }
});

it("threads resolved cfg through alias + target normalization in outbound dispatch", async () => {
  const resolvedCfg = {
    __resolvedCfgMarker: "cfg-from-secret-resolution",
    channels: {},
  } as Record<string, unknown>;
  const seen: {
    resolveCfg?: unknown;
    sendCfg?: unknown;
    to?: string;
  } = {};
  registerPlugin(
    "localchat",
    {
      deliveryMode: "direct",
      resolveTarget: ({ to, cfg }) => {
        seen.resolveCfg = cfg;
        const normalized = (to ?? "").trim().replace(/^localchat:/i, "");
        return { ok: true, to: normalized };
      },
      sendText: async ({ cfg, to }) => {
        seen.sendCfg = cfg;
        seen.to = to;
        return { channel: "localchat", messageId: "local-resolved" };
      },
    },
    ["localmsg"],
    { label: "LocalChat", config: { listAccountIds: () => [] } },
  );

  const result = await sendMessage({
    cfg: resolvedCfg,
    to: " localchat:+15551234567 ",
    content: "hi",
    channel: "localmsg",
  });

  expect(result.channel).toBe("localchat");
  expect(seen.resolveCfg).toBe(resolvedCfg);
  expect(seen.sendCfg).toBe(resolvedCfg);
  expect(seen.to).toBe("+15551234567");
});

describe("sendMessage replyToId threading", () => {
  const setupThreadChatCapture = (threads?: boolean) => {
    const capturedCtx: Parameters<NonNullable<ChannelOutboundAdapter["sendText"]>>[0][] = [];
    registerPlugin(
      "threadchat",
      {
        deliveryMode: "direct",
        sendText: async (ctx) => {
          capturedCtx.push(ctx);
          return { channel: "threadchat", messageId: "m1" };
        },
      },
      [],
      { label: "ThreadChat", capabilities: { chatTypes: ["direct", "channel"], threads } },
    );
    return capturedCtx;
  };

  it("keeps ordinary quoted replies usable when thread delivery is unsupported", async () => {
    const sends = setupThreadChatCapture(false);
    await expect(sendThreadMessage({ threadId: "child" })).rejects.toThrow(
      /does not support thread delivery/,
    );
    await expect(
      sendDemoPoll({ channel: "threadchat", threadId: "child", dryRun: true }),
    ).rejects.toThrow(/does not support thread delivery/);
    await sendThreadMessage({ replyToId: "message" });
    expect(sends).toHaveLength(1);
    expect(sends[0]?.replyToId).toBe("message");
  });

  it.each(["send", "poll"] as const)(
    "previews an opaque %s destination without a parser",
    async (action) => {
      const { runMessageAction } = await import("./message-action-runner.js");
      const warn = vi.fn(() => "Check the topic");
      const sendText = vi.fn(async () => ({ channel: "threadchat", messageId: "m1" }));
      const deliverPoll = vi.fn(async () => ({ messageId: "p1" }));
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "threadchat",
          capabilities: { chatTypes: ["channel"], threads: true },
        }),
        messaging: {
          normalizeTarget: (raw) => raw,
          targetResolver: { looksLikeId: (raw) => raw === "room" },
        },
        threading: { getThreadPreviewWarning: warn },
        outbound: {
          deliveryMode: "direct",
          resolveTarget: () => ({ ok: true, to: "room" }),
          sendText,
          sendPoll: deliverPoll,
        },
      };
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]),
      );
      const preview = (threadId: string) => {
        const params = { channel: plugin.id, to: "alias", threadId, dryRun: true };
        return action === "send" ? sendThreadMessage(params) : sendDemoPoll(params);
      };
      await expect(preview("  ")).resolves.not.toHaveProperty("warning");
      expect(warn).not.toHaveBeenCalled();
      const pending = { dryRun: true, warning: "Check the topic" };
      await expect(preview("topic-77")).resolves.toMatchObject(pending);
      const expected = { to: "room", threadId: "topic-77" };
      expect(warn).toHaveBeenCalledExactlyOnceWith(expected);
      const result = await runMessageAction({
        cfg: {},
        action,
        params: {
          channel: plugin.id,
          target: "room",
          threadId: "topic-77",
          dryRun: true,
          ...(action === "send"
            ? { message: "hi" }
            : { pollQuestion: "Ship?", pollOption: ["Yes", "No"] }),
        },
      });
      expect(result).toMatchObject({ kind: action, handledBy: "core", payload: pending });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenLastCalledWith(expected);
      expect(sendText).not.toHaveBeenCalled();
      expect(deliverPoll).not.toHaveBeenCalled();
      expect(callGatewayMock).not.toHaveBeenCalled();
    },
  );

  it.each(["send", "poll"] as const)(
    "marks the unresolved Telegram username on a scoped %s preview",
    async (action) => {
      const { runMessageAction } = await import("./message-action-runner.js");
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "channel-plugin-api.ts",
      });
      const channel = "telegram";
      setActivePluginRegistry(
        createTestRegistry([
          { pluginId: channel, source: "test", origin: "bundled", plugin: telegramPlugin },
        ]),
      );
      const cfg = {
        channels: { telegram: { botToken: "123456:fixture", apiRoot: "http://127.0.0.1:1" } },
      };
      const scoped = "-100123:topic:77";
      const alias = "@builds_forum";
      const preview = (to: string, threadId = scoped) => {
        const params = { cfg, channel, to, threadId, dryRun: true };
        return action === "send" ? sendThreadMessage(params) : sendDemoPoll(params);
      };
      const pending = { dryRun: true, warning: expect.stringContaining("numeric chat ID") };
      await expect(preview(alias)).resolves.toMatchObject(pending);
      await expect(preview("-100123")).resolves.not.toHaveProperty("warning");
      await expect(preview(alias, "77")).resolves.not.toHaveProperty("warning");
      await expect(preview("-100456")).rejects.toThrow(/scoped to the selected chat/);
      const result = await runMessageAction({
        cfg,
        action,
        params: {
          channel,
          target: alias,
          threadId: scoped,
          dryRun: true,
          ...(action === "send"
            ? { message: "hello" }
            : { pollQuestion: "Ship?", pollOption: ["Yes", "No"] }),
        },
      });
      expect(result).toMatchObject({ kind: action, handledBy: "core", payload: pending });
      expect(callGatewayMock).not.toHaveBeenCalled();
    },
  );

  it.each(["send", "poll"] as const)(
    "checks the resolved recipient on a standalone direct %s",
    async (action) => {
      const sendText = vi.fn(async () => ({ channel: "threadchat", messageId: "m1" }));
      const deliverPoll = vi.fn(async () => ({ messageId: "p1" }));
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "threadchat",
          capabilities: { chatTypes: ["channel"], threads: true },
        }),
        threading: {
          resolveCurrentChannelId: ({ to }) => to,
          deliveryThreadIds: {
            [action]:
              ({ threadId }: Readonly<Record<string, unknown>>) =>
              (to: string) => {
                if (threadId !== to + ":77") {
                  throw new Error("Wrong thread recipient");
                }
                return 77;
              },
          },
        },
        outbound: {
          deliveryMode: "direct",
          resolveTarget: () => ({ ok: true, to: "room" }),
          sendText,
          sendPoll: deliverPoll,
        },
      };
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]),
      );
      const call = (threadId: string, dryRun = false) => {
        const params = { channel: plugin.id, to: "alias", threadId, dryRun };
        return action === "send" ? sendThreadMessage(params) : sendDemoPoll(params);
      };
      await expect(call("other:77")).rejects.toThrow("Wrong thread recipient");
      await expect(call("other:77", true)).rejects.toThrow("Wrong thread recipient");
      await expect(call("room:77", true)).resolves.toMatchObject({ dryRun: true });
      expect(sendText).not.toHaveBeenCalled();
      expect(deliverPoll).not.toHaveBeenCalled();
      await call("room:77");
      expect(action === "send" ? sendText : deliverPoll).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: "room", threadId: "77" }),
      );
    },
  );

  it.each([
    { route: "standalone", to: "@builds_forum:direct-topic:42", expected: "42" },
    { route: "inbox", to: "-100123:direct-topic:42", expected: undefined },
    { route: "bare", to: "-100123", expected: "77" },
  ])(
    "keeps the Telegram $route destination through queue recovery",
    async ({ route, to, expected }) => {
      const { runMessageAction } = await import("./message-action-runner.js");
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "channel-plugin-api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([
          { pluginId: "telegram", source: "test", origin: "bundled", plugin: telegramPlugin },
        ]),
      );
      const stateDir = tempDirs.make("openclaw-inbox-topic-");
      const cfg = {
        channels: { telegram: { botToken: "123456:fixture", apiRoot: "http://127.0.0.1:1" } },
      };
      const telegram = vi.fn(async () => {
        throw new PlatformMessageNotDispatchedError("transport busy", {
          cause: new Error("not sent"),
          retryable: true,
        });
      });
      try {
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
          pinRuntimePaths();
          const channel = "telegram";
          const deps = { telegram };
          const attempt =
            route === "standalone"
              ? sendThreadMessage({ cfg, to, channel, threadId: 77, deps })
              : runMessageAction({
                  cfg,
                  action: "send",
                  forceCoreDelivery: true,
                  deps,
                  params: { channel, target: to, message: "hi" },
                  toolContext: {
                    currentChannelProvider: channel,
                    currentChannelId: "-100123",
                    currentThreadTs: "77",
                  },
                });
          await expect(attempt).rejects.toThrow("transport busy");
          const address = { channel, to: route === "standalone" ? to : `telegram:${to}` };
          const queued = readQueuedEntries(stateDir);
          expect(queued).toMatchObject([address]);
          expect(queued.map((entry) => entry.threadId)).toEqual([expected]);
          expect(telegram).toHaveBeenCalledExactlyOnceWith(
            address.to,
            route === "inbox" ? "[from -100123] hi" : "hi",
            expect.objectContaining({
              messageThreadId: expected === undefined ? undefined : Number(expected),
            }),
          );
          const deliver = vi.fn<Parameters<typeof drainPendingDeliveriesCore>[0]["deliver"]>(
            async () => [{ channel: "telegram", messageId: "inbox" }],
          );
          const drain = () =>
            drainPendingDeliveriesCore({
              drainKey: "inbox-" + stateDir,
              logLabel: "Telegram inbox recovery",
              cfg,
              stateDir,
              deliver,
              log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
              selectEntry: () => ({ match: true, bypassBackoff: true }),
            });
          await drain();
          await drain();
          expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(address));
          expect(deliver.mock.calls.map(([entry]) => entry.threadId)).toEqual([expected]);
          expect(readQueuedEntries(stateDir)).toEqual([]);
        });
      } finally {
        pinRuntimePaths();
      }
    },
  );

  it.each(["send", "poll"] as const)(
    "normalizes the inherited ID before preparing a direct %s",
    async (action) => {
      const { runMessageAction } = await import("./message-action-runner.js");
      const channel = "threadchat";
      const sendText = vi.fn(async () => ({ channel, messageId: "m1" }));
      const poll = vi.fn(async () => ({ messageId: "p1" }));
      const inherit = vi.fn(() => " 77 ");
      const select = vi.fn(() => undefined);
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: channel,
          capabilities: { chatTypes: ["channel"], threads: true },
        }),
        messaging: { normalizeTarget: (raw) => raw, targetResolver: { looksLikeId: () => true } },
        threading: {
          resolveCurrentChannelId: ({ to }) => to,
          resolveAutoThreadId: inherit,
          deliveryThreadIds: { [action]: select },
        },
        outbound: { deliveryMode: "direct", sendText, sendPoll: poll },
      };
      setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
      await expect(
        runMessageAction({
          cfg: {},
          action,
          params: {
            channel,
            target: "room",
            ...(action === "send"
              ? { message: "hello" }
              : { pollQuestion: "Ship?", pollOption: ["Yes", "No"] }),
          },
        }),
      ).resolves.toMatchObject({ kind: action, handledBy: "core" });
      expect(select).toHaveBeenCalledOnce();
      expect(inherit).toHaveBeenCalledOnce();
      expect(action === "send" ? sendText : poll).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: "room", threadId: "77" }),
      );
    },
  );

  it.each([
    ["send", "room"],
    ["poll", "room"],
    ["send", "channel:room"],
    ["poll", "channel:room"],
  ] as const)(
    "keeps a scoped selection through the %s fallback for %s",
    async (action, recipient) => {
      const fromDirectory = recipient === "channel:room";
      const scoped = recipient + ":77";
      const listGroups = vi.fn(async () => [
        { id: "room", name: "Builds", kind: "group" as const },
      ]);
      const { runMessageAction } = await import("./message-action-runner.js");
      const channel = "threadchat";
      const sendText = vi.fn(async () => ({ channel, messageId: "m1" }));
      const poll = vi.fn(async () => ({ messageId: "p1" }));
      const observed: unknown[] = [];
      const parse = ({ threadId }: Readonly<Record<string, unknown>>) => {
        observed.push(threadId);
        if (typeof threadId !== "string") {
          throw new Error("Missing scoped thread");
        }
        const resolve = (to: string) => {
          if (threadId !== to + ":77") {
            throw new Error("Wrong thread recipient");
          }
          return 77;
        };
        resolve.scopedThreadId = threadId;
        return resolve;
      };
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: channel,
          capabilities: { chatTypes: ["channel"], threads: true },
        }),
        messaging: {
          normalizeTarget: (raw) => (raw === "room" ? recipient : raw),
          targetResolver: { looksLikeId: (raw) => raw === recipient },
        },
        directory: { listGroups },
        threading: {
          resolveCurrentChannelId: ({ to }) => to,
          deliveryThreadIds: { [action]: parse },
        },
        outbound: {
          deliveryMode: "direct",
          sendText,
          sendPoll: poll,
          resolveTarget: ({ to }) => {
            expect(to).toBe(recipient);
            return { ok: true, to: "room" };
          },
        },
      };
      setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
      const run = () =>
        runMessageAction({
          cfg: {},
          action,
          params: {
            channel,
            target: fromDirectory ? "channel:Builds" : recipient,
            thread_id: scoped,
            ...(action === "send"
              ? { message: "hello" }
              : { pollQuestion: "Ship?", pollOption: ["Yes", "No"] }),
          },
        });
      const preview = (threadId: string) => {
        const params = {
          channel,
          to: recipient,
          threadId,
          dryRun: true,
          preparedPlugin: plugin,
          preparedThread: { to: recipient, threadId: "77", scopedThreadId: scoped },
        };
        return action === "send" ? sendThreadMessage(params) : sendDemoPoll(params);
      };
      await expect(preview("77")).resolves.toMatchObject({ dryRun: true });
      await expect(preview("78")).rejects.toThrow(/thread changed after thread selection/);
      expect(observed).toEqual([]);
      await expect(run()).resolves.toMatchObject({ kind: action, handledBy: "core" });
      expect(observed).toEqual([scoped]);
      if (fromDirectory) {
        expect(listGroups).toHaveBeenCalledWith(expect.objectContaining({ query: "Builds" }));
      }
      const delivered = action === "send" ? sendText : poll;
      expect(delivered).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: "room", threadId: "77" }),
      );
      for (const to of ["other", "user:room"]) {
        plugin.outbound!.resolveTarget = () => ({ ok: true, to });
        await expect(run()).rejects.toThrow(
          "The recipient or thread changed after thread selection. Confirm the intended recipient and select a thread in that conversation before trying again.",
        );
        expect(delivered).toHaveBeenCalledOnce();
      }
      plugin.outbound!.deliveryMode = "gateway";
      callGatewayMock.mockResolvedValueOnce({ messageId: "remote" });
      await run();
      expect(callGatewayMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          method: action,
          params: expect.objectContaining({ to: recipient, threadId: scoped }),
        }),
      );
      expect(observed).toEqual([scoped, scoped, scoped, scoped]);
    },
  );

  it.each([
    ["send", "scalar"],
    ["send", "callback"],
    ["poll", "scalar"],
    ["poll", "callback"],
  ] as const)(
    "relays the selected thread after discarding a blank or superseded %s hint (%s)",
    async (action, selection) => {
      const { runMessageAction } = await import("./message-action-runner.js");
      const channel = "threadchat";
      const inherit = vi.fn(() => "77");
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: channel,
          capabilities: { chatTypes: ["channel"], threads: true },
        }),
        messaging: { normalizeTarget: (raw) => raw, targetResolver: { looksLikeId: () => true } },
        threading: {
          resolveCurrentChannelId: ({ to }) => to,
          resolveAutoThreadId: inherit,
          deliveryThreadIds: {
            [action]: ({ nativeId }: Readonly<Record<string, unknown>>) => {
              if (typeof nativeId !== "number") {
                return undefined;
              }
              if (selection === "scalar") {
                return nativeId;
              }
              return (to: string) => {
                expect(to).toBe("room");
                return nativeId;
              };
            },
          },
        },
        outbound: {
          deliveryMode: "gateway",
          sendText: async () => ({ channel, messageId: "local" }),
          sendPoll: async () => ({ messageId: "local" }),
        },
      };
      setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
      const hints = [
        { thread_id: "  " },
        { thread_id: "  ", nativeId: 88 },
        { thread_id: "77", nativeId: 88 },
        { thread_id: "other:77", nativeId: 88 },
      ];
      for (const hint of hints) {
        callGatewayMock.mockResolvedValueOnce({ messageId: "remote" });
        await runMessageAction({
          cfg: {},
          action,
          params: {
            channel,
            target: "room",
            ...hint,
            ...(action === "send"
              ? { message: "hello" }
              : { pollQuestion: "Ship?", pollOption: ["Yes", "No"] }),
          },
        });
        expect(callGatewayMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            method: action,
            params: expect.objectContaining({ to: "room", threadId: String(hint.nativeId ?? 77) }),
          }),
        );
        expect(inherit).toHaveBeenCalledOnce();
      }
      expect(callGatewayMock).toHaveBeenCalledTimes(hints.length);
    },
  );

  it.each(["send", "poll"] as const)(
    "omits a blank standalone %s hint before preview, selection and dispatch",
    async (action) => {
      const sendText = vi.fn(async () => ({ channel: "threadchat", messageId: "m1" }));
      const sendPollMock = vi.fn(async () => ({ messageId: "p1" }));
      const select = vi.fn(() => " ");
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "threadchat",
          capabilities: { chatTypes: ["channel"], threads: true },
        }),
        threading: {
          resolveCurrentChannelId: ({ to }) => to,
          deliveryThreadIds: { [action]: select },
        },
        outbound: { deliveryMode: "direct", sendText, sendPoll: sendPollMock },
      };
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]),
      );
      const call = (hint: { threadId?: string }, dryRun = false) => {
        const params = { channel: plugin.id, to: "room", ...hint, dryRun };
        return action === "send" ? sendThreadMessage(params) : sendDemoPoll(params);
      };
      const delivered = action === "send" ? sendText : sendPollMock;
      for (const hint of [{}, { threadId: undefined }, { threadId: "" }, { threadId: "  " }]) {
        await expect(call(hint, true)).resolves.toMatchObject({ dryRun: true });
        expect(delivered).not.toHaveBeenCalled();
        await call(hint);
        expect(delivered).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ to: "room", threadId: undefined }),
        );
        expect(select).not.toHaveBeenCalled();
        delivered.mockClear();
      }
      await expect(call({ threadId: "7" })).rejects.toThrow(/nonempty string/);
      expect(select).toHaveBeenCalledOnce();
      expect(delivered).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["replyToId", "post123", "thread reply"],
    ["threadId", "topic456", "topic reply"],
  ] as const)("passes %s through to the outbound adapter", async (field, expected, content) => {
    const capturedCtx = setupThreadChatCapture();
    await sendThreadMessage({ content, [field]: expected });

    expect(capturedCtx).toHaveLength(1);
    expect(capturedCtx[0]?.[field]).toBe(expected);
  });
});

function setDemoPollRegistry(outboundOptions: Parameters<typeof createDemoAliasOutbound>[0] = {}) {
  registerPlugin(
    "demo-alias-channel",
    createDemoAliasOutbound(outboundOptions),
    ["workspace-chat"],
    {
      label: "Demo Alias Channel",
      config: { listAccountIds: () => [], resolveAccount: () => ({}) },
    },
  );
}

it("preserves suppression from a Gateway-backed send without inventing delivery", async () => {
  const sendText = vi.fn();
  registerPlugin("threadchat", { deliveryMode: "gateway", sendText });
  const error = new GatewayProtocolRequestError({
    code: "INVALID_REQUEST",
    message: "Message was suppressed by a message_sending hook.",
    retryable: false,
    details: {
      deliveryStatus: "suppressed",
      suppressionReason: "cancelled_by_message_sending_hook",
    },
  });
  retainGatewayResponsePayload(error, undefined);
  callGatewayMock.mockRejectedValueOnce(error);

  const result = await sendThreadMessage();

  expect(result).toMatchObject({
    via: "gateway",
    deliveryStatus: "suppressed",
    suppressionReason: "cancelled_by_message_sending_hook",
  });
  expect(result.result).toBeUndefined();
  expect(callGatewayMock).toHaveBeenCalledTimes(1);
  expect(sendText).not.toHaveBeenCalled();
});

it("preserves unrelated Gateway send failures", async () => {
  registerPlugin("threadchat", { deliveryMode: "gateway", sendText: vi.fn() });
  const error = new GatewayProtocolRequestError({
    code: "UNAVAILABLE",
    message: "Error: No delivery result",
  });
  retainGatewayResponsePayload(error, undefined);
  callGatewayMock.mockRejectedValueOnce(error);

  await expect(sendThreadMessage()).rejects.toBe(error);
  expect(callGatewayMock).toHaveBeenCalledTimes(1);
});

describe("disabled channel delivery", () => {
  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
  });
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
  });

  function dispatchDisabled(method: "send" | "poll", gateway?: OutboundMessageGatewayOptionsInput) {
    const cfg = { channels: { "demo-alias-channel": { enabled: false } } };
    const params = { cfg, gateway, channel: "demo-alias-channel" };
    return method === "send" ? sendThreadMessage(params) : sendDemoPoll(params);
  }

  it("checks the prepared poll channel before dispatching through the Gateway", async () => {
    const preparedPlugin = {
      ...createChannelTestPluginBase({ id: "demo-alias-channel" }),
      outbound: createDemoAliasOutbound({ deliveryMode: "gateway" }),
    };
    const cfg = { channels: { "demo-alias-channel": { enabled: false } } };
    await expect(sendDemoPoll({ cfg, preparedPlugin })).rejects.toThrow(
      "Channel demo-alias-channel is disabled",
    );
    expect(callGatewayMock).not.toHaveBeenCalled();

    callGatewayMock.mockResolvedValueOnce({ messageId: "poll-1" });
    await expect(sendDemoPoll({ preparedPlugin })).resolves.toMatchObject({
      result: { messageId: "poll-1" },
    });
    expect(callGatewayMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["send", true],
    ["send", false],
    ["poll", true],
    ["poll", false],
  ] as const)(
    "checks a locally disabled %s at the bound Gateway only for delegated delivery (prepared=%s)",
    async (method, prepared) => {
      setDemoPollRegistry({ deliveryMode: "gateway" });
      const preparedPlugin = {
        ...createChannelTestPluginBase({ id: "demo-alias-channel" }),
        outbound: createDemoAliasOutbound({ deliveryMode: "gateway" }),
      };
      const cfg = { channels: { "demo-alias-channel": { enabled: false } } };
      const gateway: OutboundMessageGatewayOptionsInput = {
        request: async () => {
          throw new Error("Unexpected unbound send");
        },
      };
      const request = vi.spyOn(gateway, "request").mockResolvedValue({ messageId: "delegated" });
      const send = (gatewayOwnedDelivery: boolean) => {
        const common = {
          cfg,
          preparedPlugin: prepared ? preparedPlugin : undefined,
          gateway,
          gatewayOwnedDelivery,
          channel: preparedPlugin.id,
        };
        return method === "send" ? sendThreadMessage(common) : sendDemoPoll(common);
      };
      await expect(send(true)).rejects.toThrow("Channel demo-alias-channel is disabled");
      expect(request).not.toHaveBeenCalled();
      await expect(send(false)).resolves.toMatchObject({ result: { messageId: "delegated" } });
      expect(request).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          method,
          params: expect.objectContaining({ channel: preparedPlugin.id }),
        }),
      );
      expect(callGatewayMock).not.toHaveBeenCalled();
    },
  );

  it.each(["send", "poll"] as const)(
    "honors the selected Gateway endpoint for %s without enabling local delivery",
    async (method) => {
      setDemoPollRegistry({ deliveryMode: "gateway" });
      const dispatch = (gateway: OutboundMessageGatewayOptionsInput) =>
        dispatchDisabled(method, gateway);
      await expect(dispatch({ config: { gateway: { mode: "local" } } })).rejects.toThrow(
        "Channel demo-alias-channel is disabled",
      );
      await expect(
        dispatch({ url: "wss://gateway.example", mode: GATEWAY_CLIENT_MODES.BACKEND }),
      ).rejects.toThrow("Channel demo-alias-channel is disabled");
      expect(callGatewayMock).not.toHaveBeenCalled();
      for (const gateway of [
        {
          config: {
            gateway: { mode: "remote" as const, remote: { url: "wss://gateway.example" } },
          },
        },
        { localPortOverride: 18789, ignoreEnvUrlOverride: true },
        { url: "wss://gateway.example" },
      ]) {
        callGatewayMock.mockResolvedValueOnce({ messageId: "delegated" });
        await expect(dispatch(gateway)).resolves.toMatchObject({
          result: { messageId: "delegated" },
        });
        expect(callGatewayMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ method, ...gateway }),
        );
      }
      expect(callGatewayMock).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["send", "poll"] as const)(
    "uses the runtime Gateway for %s unless connection options select local delivery",
    async (method) => {
      setDemoPollRegistry({ deliveryMode: "gateway" });
      setRuntimeConfigSnapshot({
        channels: { "demo-alias-channel": { enabled: false } },
        gateway: { mode: "remote", remote: { url: "wss://gateway.example" } },
      });
      await expect(
        dispatchDisabled(method, { config: { gateway: { mode: "local" } } }),
      ).rejects.toThrow("Channel demo-alias-channel is disabled");
      expect(callGatewayMock).not.toHaveBeenCalled();
      callGatewayMock.mockResolvedValueOnce({ messageId: "remote" });
      await expect(dispatchDisabled(method)).resolves.toMatchObject({
        result: { messageId: "remote" },
      });
      expect(callGatewayMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method }));
    },
  );

  it.each(["send", "poll"] as const)(
    "honors environment-selected Gateways for %s and rejects ignored or invalid overrides",
    async (method) => {
      setDemoPollRegistry({ deliveryMode: "gateway" });
      const dispatch = (gateway?: OutboundMessageGatewayOptionsInput) =>
        dispatchDisabled(method, gateway);
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", "invalid");
      await expect(dispatch()).rejects.toThrow("Channel demo-alias-channel is disabled");
      vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://gateway.example");
      await expect(dispatch({ ignoreEnvUrlOverride: true })).rejects.toThrow(
        "Channel demo-alias-channel is disabled",
      );
      expect(callGatewayMock).not.toHaveBeenCalled();
      callGatewayMock.mockResolvedValueOnce({ messageId: "url" });
      await expect(dispatch()).resolves.toMatchObject({ result: { messageId: "url" } });
      vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", "18789");
      callGatewayMock.mockResolvedValueOnce({ messageId: "port" });
      await expect(dispatch()).resolves.toMatchObject({ result: { messageId: "port" } });
      expect(callGatewayMock).toHaveBeenCalledTimes(2);
    },
  );
});

describe("sendPoll channel normalization", () => {
  it.each(["send", "poll"] as const)(
    "keeps hosted %s delivery on its bound Gateway",
    async (method) => {
      setDemoPollRegistry({ deliveryMode: "gateway" });
      const resolveAgentRuntimeIdentityToken = vi.fn();
      const gateway: OutboundMessageGatewayOptionsInput = {
        request: async () => {
          throw new Error("unexpected unconfigured Gateway request");
        },
        resolveAgentRuntimeIdentityToken,
      };
      const request = vi.spyOn(gateway, "request").mockResolvedValue({ messageId: "owned-1" });
      const common = {
        cfg: {},
        to: "conversation:demo-target",
        channel: "workspace-chat",
        idempotencyKey: "owned-delivery",
        gateway,
      };
      const result =
        method === "send"
          ? await sendMessage({ ...common, content: "hello" })
          : await sendPoll({ ...common, question: "Lunch?", options: ["Pizza", "Sushi"] });

      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          method,
          params: expect.objectContaining({
            channel: "demo-alias-channel",
            idempotencyKey: "owned-delivery",
          }),
        }),
      );
      expect(result.result).toMatchObject({ messageId: "owned-1" });
      expect(callGatewayMock).not.toHaveBeenCalled();
      expect(resolveAgentRuntimeIdentityToken).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "reconciles an explicit Gateway send only after dispatch (%s)",
    async (requestSent) => {
      const { callMessageGateway } = await import("./message.js");
      const timeout = new GatewayProtocolRequestTimeoutError({
        method: "message.action",
        timeoutMs: 10_000,
        requestSent,
      });
      callGatewayMock.mockRejectedValueOnce(timeout);
      if (requestSent) {
        callGatewayMock.mockResolvedValueOnce({ messageId: "settled" });
      }
      const params = { channel: "telegram", action: "send", idempotencyKey: "original-send" };
      const result = callMessageGateway({ method: "message.action", params });
      if (requestSent) {
        await expect(result).resolves.toEqual({ messageId: "settled" });
        expect(callGatewayMock).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ params, timeoutMs: 60_000 }),
        );
      } else {
        await expect(result).rejects.toBe(timeout);
      }
      expect(callGatewayMock).toHaveBeenCalledTimes(requestSent ? 2 : 1);
      expect(callGatewayMock).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ params, timeoutMs: 10_000 }),
      );
    },
  );

  it("reattaches a send whose Gateway request timed out after dispatch", async () => {
    setDemoPollRegistry({ deliveryMode: "gateway" });
    const gateway: OutboundMessageGatewayOptionsInput = {
      request: async () => {
        throw new Error("unexpected unconfigured Gateway request");
      },
    };
    const request = vi
      .spyOn(gateway, "request")
      .mockRejectedValueOnce(
        new GatewayProtocolRequestTimeoutError({
          method: "send",
          timeoutMs: 30_000,
          requestSent: true,
        }),
      )
      .mockResolvedValueOnce({ messageId: "late-media" });

    const result = await sendMessage({
      cfg: {},
      to: "conversation:demo-target",
      channel: "workspace-chat",
      content: "photo",
      idempotencyKey: "slow-upload",
      gateway,
    });

    expect(result.result).toMatchObject({ messageId: "late-media" });
    expect(request).toHaveBeenCalledTimes(2);
    for (const attempt of [1, 2]) {
      expect(request).toHaveBeenNthCalledWith(
        attempt,
        expect.objectContaining({
          method: "send",
          params: expect.objectContaining({ idempotencyKey: "slow-upload" }),
        }),
      );
    }
  });

  it.each([true, false])(
    "reattaches a transport-timed-out send only when it was dispatched (%s)",
    async (requestDispatched) => {
      setDemoPollRegistry({ deliveryMode: "gateway" });
      const timeout = new GatewayTransportError({
        kind: "timeout",
        message: "gateway timeout after 30000ms",
        connectionDetails: {
          url: "ws://127.0.0.1:18789",
          urlSource: "local loopback",
          message: "",
        },
        requestDispatched,
      });
      callGatewayMock.mockRejectedValueOnce(timeout);
      if (requestDispatched) {
        callGatewayMock.mockResolvedValueOnce({ messageId: "late" });
      }

      const sending = sendMessage({
        cfg: {},
        to: "conversation:demo-target",
        channel: "workspace-chat",
        content: "photo",
        idempotencyKey: "slow-upload",
      });

      if (requestDispatched) {
        await expect(sending).resolves.toMatchObject({ result: { messageId: "late" } });
      } else {
        await expect(sending).rejects.toBe(timeout);
      }
      expect(callGatewayMock).toHaveBeenCalledTimes(requestDispatched ? 2 : 1);
    },
  );

  it("normalizes plugin aliases for gateway polls", async () => {
    callGatewayMock.mockResolvedValueOnce({ messageId: "p1", channelId: "channel-1" });
    setDemoPollRegistry({ deliveryMode: "gateway" });

    const result = await sendDemoPoll({
      idempotencyKey: "stable-poll-key",
    });

    expect(gatewayCall()?.params?.channel).toBe("demo-alias-channel");
    expect(gatewayCall()?.params?.idempotencyKey).toBe("stable-poll-key");
    expect(result.channel).toBe("demo-alias-channel");
    expect(result.via).toBe("gateway");
    expect(result.result).toEqual({
      messageId: "p1",
      target: { kind: "channel", id: "channel-1" },
    });
  });

  it("uses direct poll fallback for direct channel plugins", async () => {
    const cfg = { channels: {} };
    const sendPollMock = vi.fn(async () => ({ messageId: "p1", conversationId: "conv-1" }));
    setDemoPollRegistry({ supportsAnonymousPolls: true, sendPoll: sendPollMock });

    const result = await sendDemoPoll({
      cfg,
      accountId: "acct-1",
      threadId: "thread-1",
      silent: true,
      isAnonymous: false,
    });

    expect(callGatewayMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      channel: "demo-alias-channel",
      to: "conversation:demo-target",
      via: "direct",
      result: {
        messageId: "p1",
        target: { kind: "conversation", id: "conv-1" },
      },
    });
    expect(sendPollMock).toHaveBeenCalledWith({
      cfg,
      to: "conversation:demo-target",
      poll: {
        question: "Lunch?",
        options: ["Pizza", "Sushi"],
        maxSelections: 1,
      },
      accountId: "acct-1",
      threadId: "thread-1",
      silent: true,
      isAnonymous: false,
    });
  });

  it.each([
    ["durationSeconds", { durationSeconds: 300 }],
    ["isAnonymous", { isAnonymous: false }],
  ] as const)("rejects unsupported direct poll option %s", async (name, params) => {
    const sendPollMock = vi.fn(async () => ({ messageId: "p1" }));
    setDemoPollRegistry({ sendPoll: sendPollMock });

    await expect(sendDemoPoll(params)).rejects.toThrow(
      `${name} is not supported for demo-alias-channel polls`,
    );

    expect(callGatewayMock).not.toHaveBeenCalled();
    expect(sendPollMock).not.toHaveBeenCalled();
  });
});

const setThreadChatGatewayRegistry = () =>
  registerPlugin("threadchat", { deliveryMode: "gateway" }, [], {
    label: "ThreadChat",
    capabilities: { chatTypes: ["direct", "channel"] },
  });

describe("gateway url override hardening", () => {
  const sendThreadChatGatewayMessage = async (
    params: Partial<Parameters<typeof sendMessage>[0]> = {},
  ) => {
    setThreadChatGatewayRegistry();
    callGatewayMock.mockResolvedValueOnce({
      messageId: params.agentId ? "m-agent" : "m1",
    });
    await sendThreadMessage(params);
    return gatewayCall();
  };

  it.each([
    {
      name: "preserves the prepared local connection for a hosted Gateway send",
      params: {
        gateway: {
          config: { gateway: { mode: "remote" as const, port: 18789 } },
          localPortOverride: 18789,
          ignoreEnvUrlOverride: true,
          tlsFingerprint: "fixture-fingerprint",
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
        },
      },
      expected: {
        config: { gateway: { mode: "remote", port: 18789 } },
        localPortOverride: 18789,
        ignoreEnvUrlOverride: true,
        tlsFingerprint: "fixture-fingerprint",
      },
    },
    {
      name: "drops gateway url overrides in backend mode (SSRF hardening)",
      params: {
        gateway: {
          url: "ws://169.254.169.254:80/latest/meta-data/",
          token: "t",
          timeoutMs: 5000,
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          clientDisplayName: "agent",
          mode: GATEWAY_CLIENT_MODES.BACKEND,
        },
      },
      expected: {
        url: undefined,
        token: "t",
        timeoutMs: 5000,
      },
    },
  ])("$name", async ({ params, expected }) => {
    const result = await sendThreadChatGatewayMessage(params);
    for (const [key, value] of Object.entries(expected)) {
      expect((result as Record<string, unknown>)[key]).toEqual(value);
    }
  });

  it.each([
    { name: "agentId", params: { agentId: "work" } },
    { name: "replyToId", params: { replyToId: "wamid.42" } },
    {
      name: "delivery options",
      params: {
        threadId: "topic456",
        forceDocument: true,
        silent: true,
        parseMode: "HTML" as const,
      },
    },
    { name: "idempotency key", params: { idempotencyKey: "stable-send-key" } },
  ])("forwards $name in gateway send params", async ({ params }) => {
    const result = await sendThreadChatGatewayMessage(params);
    expect(result.params).toMatchObject(params);
  });

  it("forwards buffer metadata for gateway delivery-mode sends", async () => {
    const media = {
      mediaUrl: "buffer://message-send/attachment",
      mediaUrls: ["buffer://message-send/attachment"],
      buffer: Buffer.from("gateway delivery bytes").toString("base64"),
      filename: "delivery.txt",
      contentType: "text/plain",
    };
    const result = await sendThreadChatGatewayMessage({
      ...media,
      mediaUrls: [...media.mediaUrls],
    });
    expect(result.params).toMatchObject(media);
  });

  it("rejects revoked authority before a gateway send RPC", async () => {
    setThreadChatGatewayRegistry();
    const onPlatformSendDispatch = vi.fn(async () => {
      throw new Error("delivery authority revoked");
    });

    await expect(
      sendThreadMessage({
        onPlatformSendDispatch,
      }),
    ).rejects.toThrow("delivery authority revoked");

    expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it("carries live authority across a gateway send RPC", async () => {
    setThreadChatGatewayRegistry();
    let authorityActive = true;
    const queueDelivery = vi.fn();
    const platformSend = vi.fn();
    callGatewayMock.mockImplementationOnce(async (call: { agentRuntimeIdentityToken?: string }) => {
      if (call.agentRuntimeIdentityToken && !authorityActive) {
        throw new Error("agent runtime authority is no longer active");
      }
      queueDelivery();
      platformSend();
      return { messageId: "must-not-send" };
    });

    await expect(
      sendThreadMessage({
        content: "must not escape",
        gateway: {
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          resolveAgentRuntimeIdentityToken: async () => "runtime-identity",
        },
        onPlatformSendDispatch: async () => {
          authorityActive = false;
        },
      }),
    ).rejects.toThrow("agent runtime authority is no longer active");

    expect(queueDelivery).not.toHaveBeenCalled();
    expect(platformSend).not.toHaveBeenCalled();
  });

  it("drops unused buffer metadata when explicit gateway media is present", async () => {
    const result = await sendThreadChatGatewayMessage({
      mediaUrl: "https://example.com/photo.png",
      buffer: Buffer.from("ignored bytes").toString("base64"),
      filename: "ignored.txt",
      contentType: "text/plain",
    });

    expect(result.params).toMatchObject({
      mediaUrl: "https://example.com/photo.png",
    });
    expect(result.params?.buffer).toBeUndefined();
    expect(result.params?.filename).toBeUndefined();
    expect(result.params?.contentType).toBeUndefined();
  });
});

const emptyRegistry = createTestRegistry([]);

const createDemoAliasOutbound = (
  opts: {
    deliveryMode?: ChannelOutboundAdapter["deliveryMode"];
    supportsAnonymousPolls?: boolean;
    sendPoll?: NonNullable<ChannelOutboundAdapter["sendPoll"]>;
  } = {},
): ChannelOutboundAdapter => ({
  deliveryMode: opts.deliveryMode ?? "direct",
  sendText: async ({ deps, to, text }) => {
    const send = deps?.["demo-alias-channel"] as
      | ((to: string, text: string, opts?: unknown) => Promise<{ messageId: string }>)
      | undefined;
    if (!send) {
      throw new Error("demo-alias-channel missing");
    }
    const result = await send(to, text);
    return { channel: "demo-alias-channel", ...result };
  },
  pollMaxOptions: 12,
  ...(opts.supportsAnonymousPolls ? { supportsAnonymousPolls: true } : {}),
  sendPoll: opts.sendPoll ?? (async () => ({ messageId: "p1" })),
});
