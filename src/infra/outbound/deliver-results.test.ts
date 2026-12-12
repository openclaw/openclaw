import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { createChannelHandler } from "./deliver-channel.js";
import type {
  ChannelHandler,
  ChannelHandlerParams,
  DeliverOutboundPayloadsCoreParams,
} from "./deliver-contracts.js";
import { deliverOutboundPayloadsCore } from "./deliver-core.js";
import type { OutboundDeliveryResult } from "./deliver-types.js";
import { resolveConfirmedDeliveryEvidence } from "./delivery-completion.js";
import { deliveryPlacementMatchesContext } from "./delivery-placement-evidence.js";
import type { DeliveryPlacementEvidence } from "./delivery-placement-evidence.types.js";
import { createUnmodifiedPreparedOutboundBatch } from "./prepared-batch.js";

vi.mock("./deliver-channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./deliver-channel.js")>()),
  createChannelHandler: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(createChannelHandler).mockReset();
});

type DeliveryOptions = Partial<
  Pick<
    DeliverOutboundPayloadsCoreParams,
    "channel" | "to" | "payloads" | "onDeliveryResult" | "onPayloadDeliveryOutcome"
  >
>;
async function unexpectedSend(): Promise<never> {
  throw new Error("Unexpected transport");
}
function deliver(
  send: (
    params: ChannelHandlerParams,
  ) => Partial<Pick<ChannelHandler, "sendText" | "sendFormattedText">>,
  options: DeliveryOptions,
) {
  vi.mocked(createChannelHandler).mockImplementation(async (params) => ({
    chunker: null,
    supportsMedia: false,
    buildTargetRef: () => ({ channel: params.channel, to: params.to }),
    sendMedia: unexpectedSend,
    sendText: unexpectedSend,
    ...send(params),
  }));
  const payloads = options.payloads ?? [{ text: "hello" }];
  return deliverOutboundPayloadsCore({
    cfg: {},
    channel: "line",
    to: "recipient",
    ...options,
    payloads,
    preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
  });
}

function progressResult(position: string) {
  return { channel: "line", messageId: "push", meta: { position } };
}

describe("delivery result reconciliation", () => {
  it.each([true, false])("reconciles aggregate receipts (formatted: %s)", async (formatted) => {
    const first = progressResult("first"),
      second = progressResult("second"),
      last = progressResult("last");
    const otherChannel = { channel: "matrix", messageId: "push" };
    const progress = formatted ? [first, otherChannel, second, last] : [first, second, last];
    const aggregate = {
      channel: "line",
      messageId: "push",
      receipt: createMessageReceiptFromOutboundResults({
        results: formatted ? [first, second] : [second, last],
      }),
    };
    const identityOnly = { channel: "line", messageId: "push", meta: { finalized: true } };
    const unreported = { channel: "line", messageId: "new" };
    const onDeliveryResult = vi.fn();
    const results = await deliver(
      (params) => {
        const send = async () => {
          for (const result of progress) {
            await params.onDeliveryResult?.(result);
          }
          return aggregate;
        };
        return formatted
          ? {
              sendFormattedText: async () => {
                await send();
                return [aggregate, identityOnly, unreported];
              },
            }
          : {
              sendText: send,
            };
      },
      formatted ? { onDeliveryResult } : {},
    );

    expect(results).toEqual(
      formatted ? [aggregate, otherChannel, identityOnly, unreported] : [first, aggregate],
    );
    if (formatted) {
      expect(onDeliveryResult.mock.calls.map(([result]) => result)).toEqual([
        ...progress,
        unreported,
      ]);
    }
  });

  it("retains immutable placement across reconciliation, aliases and payload reset", async () => {
    const nested = { roomId: "reported-room", threadId: "reported-thread" };
    const identity = { channel: "matrix", messageId: "m" };
    const progress = { ...identity, raw: [nested] };
    const final = { ...identity, meta: { hookOwner: true } };
    const onDeliveryResult = vi.fn((_result: OutboundDeliveryResult) => {
      nested.roomId = "observer-mutation";
    });
    const next: OutboundDeliveryResult = {
      ...identity,
      target: { kind: "room", id: "next-room" },
    };
    let sends = 0;
    const placements: DeliveryPlacementEvidence[] = [];
    const results = await deliver(
      (params) => ({
        sendText: async () => {
          if (sends++ > 0) {
            return next;
          }
          await params.onDeliveryResult?.(progress);
          nested.threadId = "provider-mutation";
          return final;
        },
      }),
      {
        channel: "matrix",
        payloads: [{ text: "first" }, { text: "next" }],
        onDeliveryResult,
        onPayloadDeliveryOutcome: (outcome) => {
          if (outcome.status === "sent" && outcome.reportedPlacement) {
            placements.push(outcome.reportedPlacement);
          }
        },
      },
    );
    expect(results).toEqual([final, next]);
    expect(results[0]).toBe(final);
    expect(onDeliveryResult.mock.calls.map(([result]) => result)).toEqual([progress, next]);
    const placement = { channels: ["matrix"], invalid: false };
    expect(placements).toEqual([
      { ...placement, targets: ["reported-room"], threads: ["reported-thread"] },
      { ...placement, targets: ["next-room"], threads: [] },
    ]);
    expect(Object.isFrozen(placements[0]!.channels)).toBe(true);
    expect(Object.isFrozen(placements[0]!.targets)).toBe(true);
  });
});

it.each([
  ["parts", "", false, false],
  ["parts", "second", false, true],
  ["parts", "unknown", false, true],
  ["id-list", "suppressed", true, true],
  ["primary", "unknown", true, true],
  ["id-list", " ", true, true],
  ["id-list", "second", false, true],
  ["primary", "second", "clear", true],
] as const)(
  "confirms every aggregate physical ID (%s, %s, observer mutation=%s)",
  async (representation, messageId, mutate, defaultPlacementValid) => {
    let confirmed: boolean | undefined;
    const aggregate = {
      channel: "line",
      messageId: representation === "primary" ? messageId : "first",
      receipt:
        representation === "id-list"
          ? { platformMessageIds: ["first", messageId], parts: [], sentAt: 1000 }
          : createMessageReceiptFromOutboundResults({
              results: [
                { messageId: "first" },
                { messageId: representation === "primary" ? "second" : messageId },
              ],
            }),
    };
    let invalid: boolean | undefined;
    let defaultMatches: boolean | undefined;
    await deliver(() => ({ sendText: async () => aggregate }), {
      onDeliveryResult: mutate
        ? () => {
            if (mutate === "clear") {
              Object.assign(aggregate, { messageId: "", receipt: undefined });
            } else {
              aggregate.receipt.platformMessageIds[1] = "second";
              aggregate.messageId = "first";
            }
          }
        : undefined,
      onPayloadDeliveryOutcome: (outcome) => {
        expect(outcome.status).toBe("sent");
        if (outcome.status !== "sent") {
          return;
        }
        invalid = outcome.reportedPlacement?.invalid;
        defaultMatches = deliveryPlacementMatchesContext(outcome.reportedPlacement, {
          channel: "line",
          to: "recipient",
        });
        confirmed = Boolean(
          resolveConfirmedDeliveryEvidence(
            { results: outcome.results, payloadCount: 1, payloadOutcomes: [outcome] },
            { channel: "line", to: "recipient" },
          ),
        );
      },
    });
    const hasIdentity = Boolean(messageId.trim() && !["unknown", "suppressed"].includes(messageId));
    expect(confirmed).toBe(hasIdentity);
    expect(invalid).toBe(!defaultPlacementValid);
    expect(defaultMatches).toBe(defaultPlacementValid);
  },
);

it.each([
  {
    to: "987654:topic:71",
    target: "555555",
    reported: "71",
    confirmed: false,
    meta: {
      telegramPreparedRoute: {
        requestedTo: "987654:topic:71",
        chatId: "555555",
        threadId: 71,
        threadScope: "dm",
      },
    },
  },
  { to: "987654:direct-topic:71", target: "987654", reported: "71", confirmed: true },
  {
    to: "987654:direct-topic:71",
    target: "987654:direct-topic:71",
    reported: "71",
    confirmed: true,
  },
  { to: "987654:direct-topic:71", target: "987654", reported: "72", confirmed: false },
  { to: "987654:direct-topic:71", target: "987654:topic:71", reported: "71", confirmed: false },
  { to: "987654:direct-topic:71", target: "987654", reported: "555555:topic:71", confirmed: false },
  { reported: undefined, explicit: undefined, confirmed: true },
  { reported: "72", explicit: undefined, confirmed: false },
  { reported: "72", explicit: "72", confirmed: true },
  { reported: "71", explicit: "72", confirmed: false },
])(
  "confirms only the intended Telegram topic: reported $reported / explicit $explicit",
  async ({
    to = "987654:topic:71",
    target = "987654",
    reported: threadId,
    explicit,
    confirmed: expected,
    meta,
  }) => {
    const previous = captureActivePluginRegistrySnapshot();
    try {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
      );
      const destination = {
        channel: "telegram" as const,
        to,
        threadId: explicit,
      };
      const result: OutboundDeliveryResult = {
        channel: "telegram",
        messageId: "confirmed",
        target: { kind: "chat", id: target },
        ...(meta ? { meta } : {}),
        receipt: createMessageReceiptFromOutboundResults({
          results: [{ messageId: "confirmed" }],
          threadId,
        }),
      };
      let confirmed: boolean | undefined;
      await deliver(() => ({ sendText: async () => result }), {
        ...destination,
        onPayloadDeliveryOutcome: (outcome) => {
          confirmed = Boolean(
            resolveConfirmedDeliveryEvidence(
              { results: [result], payloadCount: 1, payloadOutcomes: [outcome] },
              destination,
            ),
          );
          if (outcome.status === "sent") {
            expect(deliveryPlacementMatchesContext(outcome.reportedPlacement, destination)).toBe(
              false,
            );
          }
        },
      });
      expect(confirmed).toBe(expected);
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  },
);

it("does not confirm two source payloads from one acknowledged index", async () => {
  await deliver(() => ({ sendText: async () => ({ channel: "line", messageId: "accepted" }) }), {
    onPayloadDeliveryOutcome: (outcome) => {
      expect(outcome.status).toBe("sent");
      if (outcome.status !== "sent") {
        throw new Error("Expected an accepted physical send");
      }
      expect(
        resolveConfirmedDeliveryEvidence(
          { results: outcome.results, payloadCount: 2, payloadOutcomes: [outcome, outcome] },
          { channel: "line", to: "recipient" },
        ),
      ).toBeUndefined();
    },
  });
});
