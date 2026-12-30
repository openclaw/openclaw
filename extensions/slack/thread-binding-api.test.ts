import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebClient } from "@slack/web-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureDeliveryPlacementEvidence,
  resolveDeliveryPlacementEvidence,
} from "../../src/infra/outbound/delivery-placement-evidence.js";
import type { SlackPostMessagePayload } from "./src/post-message-payload.js";
import { sendMessageSlack } from "./src/send.js";
import { captureTransportContext, resolveDeliveryPlacement } from "./thread-binding-api.js";

const clients = vi.hoisted(() => ({
  createSlackReadClient: vi.fn(),
  getSlackWriteClient: vi.fn(),
}));

vi.mock("./src/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/client.js")>()),
  ...clients,
}));

type Post = (request: SlackPostMessagePayload) => Promise<Record<string, unknown>>;
type Lookup = (request: Record<string, unknown>) => Promise<Record<string, unknown>>;

describe("Slack DM delivery placement evidence (#225298)", () => {
  beforeEach(() => {
    clients.createSlackReadClient.mockReset();
    clients.getSlackWriteClient.mockReset();
  });

  it("confirms user DM delivery when slackPreparedRoute binds the user to the DM channel", async () => {
    const stub = {
      chat: {
        postMessage: vi.fn<Post>(async () => ({
          ok: true,
          channel: "D12345678",
          ts: "1782584647.000010",
        })),
      },
      conversations: {
        history: vi.fn<Lookup>(async () => ({ messages: [] })),
        open: vi.fn<Lookup>(async () => ({ channel: { id: "D12345678" } })),
        replies: vi.fn<Lookup>(async () => ({ messages: [] })),
      },
    } as const;
    const result = await sendMessageSlack("user:U12345678", "scheduled report", {
      cfg: { channels: { slack: { botToken: "xoxb-test" } } },
      client: stub as unknown as WebClient,
      deliveryQueueId: "queue-1",
    });

    expect(result.meta?.slackPreparedRoute).toEqual({
      requestedTo: "user:U12345678",
      recipientKind: "user",
      recipientId: "U12345678",
      channelId: "D12345678",
    });

    const placement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: result.messageId,
        target: { kind: "channel", id: result.channelId },
        meta: result.meta,
        receipt: result.receipt,
      },
      "slack",
    );

    expect(
      resolveDeliveryPlacementEvidence(placement, {
        channel: "slack",
        to: "user:U12345678",
      }),
    ).toEqual({ canonicalTo: "channel:D12345678" });
  });

  it("rejects unverified user-to-channel mismatch when no transport route binding exists", () => {
    const placement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: "1782584647.000011",
        target: { kind: "channel", id: "D12345678" },
      },
      "slack",
    );

    expect(
      resolveDeliveryPlacementEvidence(placement, {
        channel: "slack",
        to: "user:U12345678",
      }),
    ).toBeUndefined();
  });

  it("rejects mismatched channel, user, thread, and team bindings", () => {
    const fact = captureTransportContext({
      meta: {
        slackPreparedRoute: {
          requestedTo: "team:T11111111:user:U12345678",
          recipientKind: "user",
          recipientId: "U12345678",
          channelId: "D12345678",
          teamId: "T11111111",
        },
      },
    });
    expect(fact).toBeDefined();

    expect(
      resolveDeliveryPlacement({
        intended: { to: "team:T11111111:user:U12345678" },
        reported: { targets: ["team:T11111111:channel:D12345678"], threads: [] },
        contexts: [fact!],
      }),
    ).toEqual({ canonicalTo: "team:T11111111:channel:D12345678" });

    expect(
      resolveDeliveryPlacement({
        intended: { to: "team:T11111111:user:U12345678" },
        reported: { targets: ["channel:D99999999"], threads: [] },
        contexts: [fact!],
      }),
    ).toBeUndefined();

    expect(
      resolveDeliveryPlacement({
        intended: { to: "team:T11111111:user:U99999999" },
        reported: { targets: ["channel:D12345678"], threads: [] },
        contexts: [fact!],
      }),
    ).toBeUndefined();

    expect(
      resolveDeliveryPlacement({
        intended: { to: "team:T22222222:user:U12345678" },
        reported: { targets: ["channel:D12345678"], threads: [] },
        contexts: [fact!],
      }),
    ).toBeUndefined();

    expect(
      resolveDeliveryPlacement({
        intended: { to: "team:T11111111:user:U12345678" },
        reported: { targets: ["channel:D12345678"], threads: ["1782584647.000099"] },
        contexts: [fact!],
      }),
    ).toBeUndefined();
  });

  it("keeps queued slackPreparedRoute bound to looked-up DM channel on response channel mismatch", async () => {
    const stub = {
      chat: {
        postMessage: vi.fn<Post>(async () => ({
          ok: true,
          channel: "D0OTHERDM",
          ts: "1782584647.000020",
        })),
      },
      conversations: {
        open: vi.fn<Lookup>(async () => ({ channel: { id: "D0OWNERDM" } })),
      },
    } as const;

    const result = await sendMessageSlack("user:U12345678", "scheduled report", {
      cfg: { channels: { slack: { botToken: "xoxb-test" } } },
      client: stub as unknown as WebClient,
      deliveryQueueId: "queue-conflict",
    });

    expect(result.channelId).toBe("D0OTHERDM");
    expect(result.meta?.slackPreparedRoute).toEqual({
      requestedTo: "user:U12345678",
      recipientKind: "user",
      recipientId: "U12345678",
      channelId: "D0OWNERDM",
    });

    const placement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: result.messageId,
        target: { kind: "channel", id: result.channelId },
        meta: result.meta,
        receipt: result.receipt,
      },
      "slack",
    );

    expect(
      resolveDeliveryPlacementEvidence(placement, {
        channel: "slack",
        to: "user:U12345678",
      }),
    ).toBeUndefined();
  });

  it("attaches slackPreparedRoute on block sends and delivery callbacks", async () => {
    const seenCallbacks: Array<{ channelId: string; routeChannel?: string }> = [];
    const stub = {
      chat: {
        postMessage: vi.fn<Post>(async () => ({
          ok: true,
          channel: "D12345678",
          ts: "1782584647.000030",
        })),
      },
      conversations: {
        open: vi.fn<Lookup>(async () => ({ channel: { id: "D12345678" } })),
      },
    } as const;

    const result = await sendMessageSlack("user:U12345678", "fallback text", {
      cfg: { channels: { slack: { botToken: "xoxb-test" } } },
      client: stub as unknown as WebClient,
      deliveryQueueId: "queue-blocks",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "Block report" } }],
      onDeliveryResult: async (deliveryResult) => {
        seenCallbacks.push({
          channelId: deliveryResult.channelId,
          routeChannel: deliveryResult.meta?.slackPreparedRoute?.channelId,
        });
      },
    });

    expect(seenCallbacks).toEqual([{ channelId: "D12345678", routeChannel: "D12345678" }]);
    expect(result.meta?.slackPreparedRoute).toEqual({
      requestedTo: "user:U12345678",
      recipientKind: "user",
      recipientId: "U12345678",
      channelId: "D12345678",
    });

    const placement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: result.messageId,
        target: { kind: "channel", id: result.channelId },
        meta: result.meta,
        receipt: result.receipt,
      },
      "slack",
    );

    expect(
      resolveDeliveryPlacementEvidence(placement, {
        channel: "slack",
        to: "user:U12345678",
      }),
    ).toEqual({ canonicalTo: "channel:D12345678" });
  });

  it("omits slackPreparedRoute for direct unqueued user posts without a lookup", async () => {
    const stub = {
      chat: {
        postMessage: vi.fn<Post>(async () => ({
          ok: true,
          channel: "D12345678",
          ts: "1782584647.000040",
        })),
      },
      conversations: {
        open: vi.fn<Lookup>(async () => ({ channel: { id: "D12345678" } })),
      },
    } as const;

    const result = await sendMessageSlack("user:U12345678", "direct unqueued ping", {
      cfg: { channels: { slack: { botToken: "xoxb-test" } } },
      client: stub as unknown as WebClient,
    });

    expect(stub.conversations.open).not.toHaveBeenCalled();
    expect(result.meta?.slackPreparedRoute).toBeUndefined();
  });
});

describe("Slack DM delivery placement via real WebClient loopback HTTP", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => {
        server.closeAllConnections?.();
        return new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        });
      }),
    );
  });

  async function startLoopbackSlack(
    responseChannelOverride?: string,
    options?: { conversationsOpenError?: string },
  ) {
    const postedByChannel = new Map<
      string,
      Array<{ ts: string; text?: string; blocks?: unknown }>
    >();
    let seq = 1;
    let openCalls = 0;

    const readBody = (req: IncomingMessage) =>
      new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
      });

    const parseParams = (req: IncomingMessage, raw: string): Record<string, string> => {
      const contentType = req.headers["content-type"] ?? "";
      if (contentType.includes("application/json")) {
        return JSON.parse(raw) as Record<string, string>;
      }
      return Object.fromEntries(new URLSearchParams(raw).entries());
    };

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const raw = await readBody(req);
      const method = (req.url ?? "").replace(/^\/+/, "").split("?")[0];
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("connection", "close");

      if (method === "conversations.open") {
        openCalls += 1;
        if (options?.conversationsOpenError) {
          res.end(JSON.stringify({ ok: false, error: options.conversationsOpenError }));
          return;
        }
        res.end(JSON.stringify({ ok: true, channel: { id: "D0OWNERDM" } }));
        return;
      }

      if (method === "chat.postMessage") {
        const body = parseParams(req, raw);
        const reportedChannel = responseChannelOverride ?? String(body.channel);
        const ts = `1782584647.${String(seq++).padStart(6, "0")}`;
        const list = postedByChannel.get(reportedChannel) ?? [];
        list.push({ ts, text: body.text, blocks: body.blocks });
        postedByChannel.set(reportedChannel, list);
        res.end(
          JSON.stringify({
            ok: true,
            channel: reportedChannel,
            ts,
            message: { ts, text: body.text ?? "" },
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "unknown_method" }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const client = new WebClient("xoxb-loopback-test", {
      slackApiUrl: `http://127.0.0.1:${port}/`,
    });
    return { client, postedByChannel, getOpenCalls: () => openCalls };
  }

  it("confirms queued text, block, and multipart sends and rejects response channel conflicts over @slack/web-api", async () => {
    const { client, postedByChannel } = await startLoopbackSlack();
    const cfg = { channels: { slack: { botToken: "xoxb-loopback-test", textChunkLimit: 25 } } };

    const textResult = await sendMessageSlack("user:U0OWNER", "Single text report", {
      cfg,
      client,
      deliveryQueueId: "q-http-text",
    });
    const textPlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: textResult.messageId,
        target: { kind: "channel", id: textResult.channelId },
        meta: textResult.meta,
        receipt: textResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(textPlacement, { channel: "slack", to: "user:U0OWNER" }),
    ).toEqual({ canonicalTo: "channel:D0OWNERDM" });

    const blockResult = await sendMessageSlack("user:U0OWNER", "Block fallback", {
      cfg,
      client,
      deliveryQueueId: "q-http-blocks",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "Block HTTP report" } }],
    });
    const blockPlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: blockResult.messageId,
        target: { kind: "channel", id: blockResult.channelId },
        meta: blockResult.meta,
        receipt: blockResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(blockPlacement, { channel: "slack", to: "user:U0OWNER" }),
    ).toEqual({ canonicalTo: "channel:D0OWNERDM" });

    const multiResult = await sendMessageSlack(
      "user:U0OWNER",
      "First report segment followed by second segment",
      {
        cfg,
        client,
        deliveryQueueId: "q-http-multi",
      },
    );
    expect(multiResult.receipt.parts.length).toBeGreaterThan(1);
    const multiPlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: multiResult.messageId,
        target: { kind: "channel", id: multiResult.channelId },
        meta: multiResult.meta,
        receipt: multiResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(multiPlacement, { channel: "slack", to: "user:U0OWNER" }),
    ).toEqual({ canonicalTo: "channel:D0OWNERDM" });

    expect(postedByChannel.get("D0OWNERDM")?.length).toBe(2 + multiResult.receipt.parts.length);

    const conflictHarness = await startLoopbackSlack("D0OTHERDM");
    const conflictResult = await sendMessageSlack("user:U0OWNER", "Conflicting response", {
      cfg,
      client: conflictHarness.client,
      deliveryQueueId: "q-http-conflict",
    });
    expect(conflictResult.meta?.slackPreparedRoute?.channelId).toBe("D0OWNERDM");
    expect(conflictResult.channelId).toBe("D0OTHERDM");
    const conflictPlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: conflictResult.messageId,
        target: { kind: "channel", id: conflictResult.channelId },
        meta: conflictResult.meta,
        receipt: conflictResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(conflictPlacement, { channel: "slack", to: "user:U0OWNER" }),
    ).toBeUndefined();
  });

  it("confirms tracked unqueued announces without deliveryQueueId, rejects conflicts, and falls back on missing_scope", async () => {
    const { client, postedByChannel, getOpenCalls } = await startLoopbackSlack();
    const cfg = { channels: { slack: { botToken: "xoxb-loopback-test", textChunkLimit: 25 } } };
    const trackedCallbacks: unknown[] = [];

    const announceTextResult = await sendMessageSlack("user:U0OWNER", "Single announce report", {
      cfg,
      client,
      onPlatformSendDispatch: async () => undefined,
      onDeliveryResult: (deliveryResult) => {
        trackedCallbacks.push(deliveryResult);
      },
    });
    expect(getOpenCalls()).toBe(1);
    const textPlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: announceTextResult.messageId,
        target: { kind: "channel", id: announceTextResult.channelId },
        meta: announceTextResult.meta,
        receipt: announceTextResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(textPlacement, { channel: "slack", to: "user:U0OWNER" }),
    ).toEqual({ canonicalTo: "channel:D0OWNERDM" });

    const announceMultiResult = await sendMessageSlack(
      "user:U0OWNER",
      "First announce segment followed by second segment",
      {
        cfg,
        client,
        onPlatformSendDispatch: async () => undefined,
        onDeliveryResult: (deliveryResult) => {
          trackedCallbacks.push(deliveryResult);
        },
      },
    );
    expect(getOpenCalls()).toBe(1);
    expect(announceMultiResult.receipt.parts.length).toBeGreaterThan(1);
    expect(trackedCallbacks).toHaveLength(1 + announceMultiResult.receipt.parts.length);
    const multiPlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: announceMultiResult.messageId,
        target: { kind: "channel", id: announceMultiResult.channelId },
        meta: announceMultiResult.meta,
        receipt: announceMultiResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(multiPlacement, { channel: "slack", to: "user:U0OWNER" }),
    ).toEqual({ canonicalTo: "channel:D0OWNERDM" });
    expect(postedByChannel.get("D0OWNERDM")?.length).toBe(
      1 + announceMultiResult.receipt.parts.length,
    );

    const conflictHarness = await startLoopbackSlack("D0OTHERDM");
    const conflictAnnounceResult = await sendMessageSlack(
      "user:U0OWNER",
      "Conflicting announce response",
      {
        cfg,
        client: conflictHarness.client,
        onPlatformSendDispatch: async () => undefined,
        onDeliveryResult: () => undefined,
      },
    );
    expect(conflictAnnounceResult.meta?.slackPreparedRoute?.channelId).toBe("D0OWNERDM");
    expect(conflictAnnounceResult.channelId).toBe("D0OTHERDM");
    const conflictPlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: conflictAnnounceResult.messageId,
        target: { kind: "channel", id: conflictAnnounceResult.channelId },
        meta: conflictAnnounceResult.meta,
        receipt: conflictAnnounceResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(conflictPlacement, { channel: "slack", to: "user:U0OWNER" }),
    ).toBeUndefined();

    const missingScopeHarness = await startLoopbackSlack("D0OWNERDM", {
      conversationsOpenError: "missing_scope",
    });
    const missingScopeResult = await sendMessageSlack("user:U0OWNER", "Direct fallback announce", {
      cfg,
      client: missingScopeHarness.client,
      onPlatformSendDispatch: async () => undefined,
      onDeliveryResult: () => undefined,
    });
    expect(missingScopeHarness.getOpenCalls()).toBe(1);
    expect(missingScopeResult.channelId).toBe("D0OWNERDM");
    expect(missingScopeResult.meta?.slackPreparedRoute).toBeUndefined();
    const missingScopePlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: missingScopeResult.messageId,
        target: { kind: "channel", id: missingScopeResult.channelId },
        meta: missingScopeResult.meta,
        receipt: missingScopeResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(missingScopePlacement, {
        channel: "slack",
        to: "user:U0OWNER",
      }),
    ).toBeUndefined();

    const lookupFailureHarness = await startLoopbackSlack("D0OWNERDM", {
      conversationsOpenError: "internal_error",
    });
    const lookupFailureResult = await sendMessageSlack(
      "user:U0OWNER",
      "Direct fallback announce on transient lookup error",
      {
        cfg,
        client: lookupFailureHarness.client,
        onPlatformSendDispatch: async () => undefined,
        onDeliveryResult: () => undefined,
      },
    );
    expect(lookupFailureHarness.getOpenCalls()).toBe(1);
    expect(lookupFailureResult.channelId).toBe("D0OWNERDM");
    expect(lookupFailureResult.meta?.slackPreparedRoute).toBeUndefined();
    const lookupFailurePlacement = captureDeliveryPlacementEvidence(
      {
        channel: "slack",
        messageId: lookupFailureResult.messageId,
        target: { kind: "channel", id: lookupFailureResult.channelId },
        meta: lookupFailureResult.meta,
        receipt: lookupFailureResult.receipt,
      },
      "slack",
    );
    expect(
      resolveDeliveryPlacementEvidence(lookupFailurePlacement, {
        channel: "slack",
        to: "user:U0OWNER",
      }),
    ).toBeUndefined();
  });
});
