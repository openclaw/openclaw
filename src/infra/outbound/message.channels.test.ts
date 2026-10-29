// Covers channel-specific outbound adapter behavior for message sends,
// structured payloads, and channel capability interactions.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayProtocolRequestTimeoutError } from "../../../packages/gateway-client/src/protocol-request.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { ChannelOutboundAdapter, ChannelPlugin } from "../../channels/plugins/types.public.js";
import { pinRuntimePaths } from "../../config/paths.js";
import { GatewayTransportError } from "../../gateway/transport-error.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { drainPendingDeliveriesCore } from "./delivery-queue-recovery.js";
import type { OutboundMessageGatewayOptionsInput } from "./message-gateway-options.js";

const setRegistry = (registry: ReturnType<typeof createTestRegistry>) => {
  setActivePluginRegistry(registry);
};

const callGatewayMock = vi.fn();
// mock-isolation: Captures Gateway RPCs; the real transport-error guard classifies timeouts.
vi.mock("../../gateway/call.js", async () => ({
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
  setRegistry(emptyRegistry);
});

afterEach(() => {
  setRegistry(emptyRegistry);
});

function gatewayCall(): {
  url?: string;
  token?: string;
  timeoutMs?: number;
  params?: Record<string, unknown>;
} {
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

describe("sendMessage live-only delivery", () => {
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
        const plugin: ChannelPlugin = {
          ...createChannelTestPluginBase({ id: "threadchat" }),
          outbound: { deliveryMode: "direct", sendText },
        };
        setRegistry(createTestRegistry([{ pluginId: "threadchat", source: "test", plugin }]));
        const onDeliveryIntent = vi.fn(() => {
          throw new Error("simulated crash after queue persistence");
        });

        await sendMessage({
          cfg: {},
          to: "channel:town-square",
          content: "live only",
          channel: "threadchat",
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
});

describe("sendMessage channel normalization", () => {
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
    const localChatAliasPlugin: ChannelPlugin = {
      id: "localchat",
      meta: {
        id: "localchat",
        label: "LocalChat",
        selectionLabel: "LocalChat",
        docsPath: "/channels/localchat",
        blurb: "LocalChat test stub.",
        aliases: ["localmsg"],
      },
      capabilities: { chatTypes: ["direct"] },
      config: {
        listAccountIds: () => [],
        resolveAccount: () => ({}),
      },
      outbound: {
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
        sendMedia: async ({ cfg, to }) => {
          seen.sendCfg = cfg;
          seen.to = to;
          return { channel: "localchat", messageId: "local-resolved-media" };
        },
      },
    };

    setRegistry(
      createTestRegistry([
        {
          pluginId: "localchat",
          source: "test",
          plugin: localChatAliasPlugin,
        },
      ]),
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
});

describe("sendMessage replyToId threading", () => {
  const setupThreadChatCapture = () => {
    const capturedCtx: Record<string, unknown>[] = [];
    const plugin = createThreadChatLikePlugin({
      onSendText: (ctx) => {
        capturedCtx.push(ctx);
      },
    });
    setRegistry(createTestRegistry([{ pluginId: "threadchat", source: "test", plugin }]));
    return capturedCtx;
  };

  it.each([
    {
      name: "passes replyToId through to the outbound adapter",
      params: { content: "thread reply", replyToId: "post123" },
      field: "replyToId",
      expected: "post123",
    },
    {
      name: "passes threadId through to the outbound adapter",
      params: { content: "topic reply", threadId: "topic456" },
      field: "threadId",
      expected: "topic456",
    },
  ])("$name", async ({ params, field, expected }) => {
    const capturedCtx = setupThreadChatCapture();

    await sendMessage({
      cfg: {},
      to: "channel:town-square",
      channel: "threadchat",
      ...params,
    });

    expect(capturedCtx).toHaveLength(1);
    expect(capturedCtx[0]?.[field]).toBe(expected);
  });
});

function setDemoPollRegistry(outboundOptions: Parameters<typeof createDemoAliasOutbound>[0] = {}) {
  setRegistry(
    createTestRegistry([
      {
        pluginId: "demo-alias-channel",
        source: "test",
        plugin: createDemoAliasPlugin({
          aliases: ["workspace-chat"],
          outbound: createDemoAliasOutbound({ includePoll: true, ...outboundOptions }),
        }),
      },
    ]),
  );
}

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

  it("reattaches a send whose Gateway request timed out after dispatch", async () => {
    setDemoPollRegistry({ deliveryMode: "gateway" });
    const gateway: OutboundMessageGatewayOptionsInput = {
      request: async () => {
        throw new Error("unexpected unconfigured Gateway request");
      },
    };
    const request = vi
      .spyOn(gateway, "request")
      // The upload outlives the caller's timer, but the Gateway keeps sending.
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

      // A send that never reached the Gateway cannot be joined; retrying would deliver anew.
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

    const result = await sendPoll({
      cfg: {},
      to: "conversation:demo-target",
      question: "Lunch?",
      options: ["Pizza", "Sushi"],
      channel: "Workspace-Chat",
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

    const result = await sendPoll({
      cfg,
      to: "conversation:demo-target",
      question: "Lunch?",
      options: ["Pizza", "Sushi"],
      channel: "Workspace-Chat",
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
    {
      name: "durationSeconds",
      params: { durationSeconds: 300 },
      message: "durationSeconds is not supported for demo-alias-channel polls",
    },
    {
      name: "isAnonymous",
      params: { isAnonymous: false },
      message: "isAnonymous is not supported for demo-alias-channel polls",
    },
  ])("rejects unsupported direct poll option $name", async ({ params, message }) => {
    const sendPollMock = vi.fn(async () => ({ messageId: "p1" }));
    setDemoPollRegistry({ sendPoll: sendPollMock });

    await expect(
      sendPoll({
        cfg: {},
        to: "conversation:demo-target",
        question: "Lunch?",
        options: ["Pizza", "Sushi"],
        channel: "Workspace-Chat",
        ...params,
      }),
    ).rejects.toThrow(message);

    expect(callGatewayMock).not.toHaveBeenCalled();
    expect(sendPollMock).not.toHaveBeenCalled();
  });
});

const setThreadChatGatewayRegistry = () => {
  setRegistry(
    createTestRegistry([
      {
        pluginId: "threadchat",
        source: "test",
        plugin: {
          ...createThreadChatLikePlugin({ onSendText: () => {} }),
          outbound: { deliveryMode: "gateway" },
        },
      },
    ]),
  );
};

describe("gateway url override hardening", () => {
  const sendThreadChatGatewayMessage = async (
    params: Partial<Parameters<typeof sendMessage>[0]> = {},
  ) => {
    setThreadChatGatewayRegistry();
    callGatewayMock.mockResolvedValueOnce({
      messageId: params.agentId ? "m-agent" : "m1",
    });
    await sendMessage({
      cfg: {},
      to: "channel:town-square",
      content: "hi",
      channel: "threadchat",
      ...params,
    });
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
    {
      name: "forwards explicit agentId in gateway send params",
      params: {
        agentId: "work",
      },
      expected: {
        params: {
          agentId: "work",
        },
      },
    },
    {
      name: "forwards replyToId in gateway send params",
      params: {
        replyToId: "wamid.42",
      },
      expected: {
        params: {
          replyToId: "wamid.42",
        },
      },
    },
    {
      name: "forwards gateway delivery options in send params",
      params: {
        threadId: "topic456",
        forceDocument: true,
        silent: true,
        parseMode: "HTML" as const,
      },
      expected: {
        params: {
          threadId: "topic456",
          forceDocument: true,
          silent: true,
          parseMode: "HTML",
        },
      },
    },
    {
      name: "preserves an explicit send idempotency key",
      params: {
        idempotencyKey: "stable-send-key",
      },
      expected: {
        params: {
          idempotencyKey: "stable-send-key",
        },
      },
    },
  ])("$name", async ({ params, expected }) => {
    const result = await sendThreadChatGatewayMessage(params);
    for (const [key, value] of Object.entries(expected)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [nestedKey, nestedValue] of Object.entries(value)) {
          expect(
            ((result as Record<string, unknown>)[key] as Record<string, unknown>)[nestedKey],
          ).toEqual(nestedValue);
        }
        continue;
      }
      expect((result as Record<string, unknown>)[key]).toEqual(value);
    }
  });

  it("forwards buffer metadata for gateway delivery-mode sends", async () => {
    const buffer = Buffer.from("gateway delivery bytes").toString("base64");
    const result = await sendThreadChatGatewayMessage({
      mediaUrl: "buffer://message-send/attachment",
      mediaUrls: ["buffer://message-send/attachment"],
      buffer,
      filename: "delivery.txt",
      contentType: "text/plain",
    });

    expect(result.params).toMatchObject({
      mediaUrl: "buffer://message-send/attachment",
      mediaUrls: ["buffer://message-send/attachment"],
      buffer,
      filename: "delivery.txt",
      contentType: "text/plain",
    });
  });

  it("rejects revoked authority before a gateway send RPC", async () => {
    setThreadChatGatewayRegistry();
    const onPlatformSendDispatch = vi.fn(async () => {
      throw new Error("delivery authority revoked");
    });

    await expect(
      sendMessage({
        cfg: {},
        to: "channel:town-square",
        content: "hi",
        channel: "threadchat",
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
      sendMessage({
        cfg: {},
        to: "channel:town-square",
        content: "must not escape",
        channel: "threadchat",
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

const createDemoAliasPlugin = (params?: {
  aliases?: string[];
  outbound?: ChannelOutboundAdapter;
}): ChannelPlugin => {
  const base = createChannelTestPluginBase({
    id: "demo-alias-channel",
    label: "Demo Alias Channel",
    docsPath: "/channels/demo-alias-channel",
    config: { listAccountIds: () => [], resolveAccount: () => ({}) },
  });
  return {
    ...base,
    meta: {
      ...base.meta,
      ...(params?.aliases ? { aliases: params.aliases } : {}),
    },
    ...(params?.outbound ? { outbound: params.outbound } : {}),
  };
};

const createDemoAliasOutbound = (opts?: {
  deliveryMode?: ChannelOutboundAdapter["deliveryMode"];
  includePoll?: boolean;
  supportsAnonymousPolls?: boolean;
  supportsPollDurationSeconds?: boolean;
  sendPoll?: NonNullable<ChannelOutboundAdapter["sendPoll"]>;
}): ChannelOutboundAdapter => ({
  deliveryMode: opts?.deliveryMode ?? "direct",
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
  sendMedia: async ({ deps, to, text, mediaUrl }) => {
    const send = deps?.["demo-alias-channel"] as
      | ((to: string, text: string, opts?: unknown) => Promise<{ messageId: string }>)
      | undefined;
    if (!send) {
      throw new Error("demo-alias-channel missing");
    }
    const result = await send(to, text, { mediaUrl });
    return { channel: "demo-alias-channel", ...result };
  },
  ...(opts?.includePoll
    ? {
        pollMaxOptions: 12,
        ...(opts.supportsAnonymousPolls ? { supportsAnonymousPolls: true } : {}),
        ...(opts.supportsPollDurationSeconds ? { supportsPollDurationSeconds: true } : {}),
        sendPoll: opts.sendPoll ?? (async () => ({ messageId: "p1" })),
      }
    : {}),
});

const createThreadChatLikePlugin = (opts: {
  onSendText: (ctx: Record<string, unknown>) => void;
}): ChannelPlugin => ({
  id: "threadchat",
  meta: {
    id: "threadchat",
    label: "ThreadChat",
    selectionLabel: "ThreadChat",
    docsPath: "/channels/threadchat",
    blurb: "ThreadChat test stub.",
  },
  capabilities: { chatTypes: ["direct", "channel"] },
  config: {
    listAccountIds: () => ["default"],
    resolveAccount: () => ({}),
  },
  outbound: {
    deliveryMode: "direct",
    sendText: async (ctx) => {
      opts.onSendText(ctx as unknown as Record<string, unknown>);
      return { channel: "threadchat", messageId: "m1" };
    },
    sendMedia: async () => ({ channel: "threadchat", messageId: "m2" }),
  },
});
