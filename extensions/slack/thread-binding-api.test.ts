import type { WebClient } from "@slack/web-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
});
