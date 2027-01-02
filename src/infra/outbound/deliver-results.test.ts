import assert from "node:assert/strict";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import * as publicArtifacts from "../../channels/plugins/optional-public-artifact.js";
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

async function sentOutcome(result: OutboundDeliveryResult, options: DeliveryOptions = {}) {
  const report = vi.fn<NonNullable<DeliveryOptions["onPayloadDeliveryOutcome"]>>();
  await deliver(() => ({ sendText: async () => result }), {
    ...options,
    onPayloadDeliveryOutcome: report,
  });
  const outcome = report.mock.calls[0]?.[0];
  assert(outcome?.status === "sent");
  return outcome;
}

it.each([
  ["parts", "", false, false],
  ["parts", "unknown", false, true],
  ["id-list", "suppressed", false, true],
  ["id-list", " ", false, true],
  ["id-list", "second", true, true],
  ["primary", "unknown", false, true],
  ["primary", "second", true, true],
] as const)(
  "checks %s identity %j as reported before observer mutation",
  async (field, id, confirmed, defaultPlacementValid) => {
    const destination = { channel: "line", to: "recipient" };
    const receipt =
      field === "id-list"
        ? { platformMessageIds: ["first", id], parts: [], sentAt: 1000 }
        : createMessageReceiptFromOutboundResults({
            results: [{ messageId: "first" }, { messageId: field === "primary" ? "second" : id }],
          });
    const result = {
      channel: "line" as const,
      messageId: field === "primary" ? id : "first",
      receipt,
    };
    const outcome = await sentOutcome(result, {
      onDeliveryResult: () => {
        if (confirmed) {
          Object.assign(result, { messageId: "", receipt: undefined });
        } else {
          receipt.platformMessageIds[1] = "second";
          result.messageId = "first";
        }
      },
    });
    const batch = { results: outcome.results, payloadCount: 1, payloadOutcomes: [outcome] };
    expect(Boolean(resolveConfirmedDeliveryEvidence(batch, destination))).toBe(confirmed);
    expect(deliveryPlacementMatchesContext(outcome.reportedPlacement, destination)).toBe(
      defaultPlacementValid,
    );
  },
);

it.each([
  ["user:123", "456", true],
  ["user:124", "456", false],
  ["user:123", "457", false],
  ["channel:456", "456", false],
] as const)("checks the Discord DM lookup for %s delivered to %s", async (to, id, confirmed) => {
  const destination = { channel: "discord" as const, to };
  const outcome = await sentOutcome(
    {
      channel: "discord",
      messageId: "789",
      target: { kind: "channel", id },
      meta: { discordDmUserId: "123", discordDmChannelId: "456" },
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ messageId: "789", channelId: id }],
      }),
    },
    destination,
  );
  const batch = { results: outcome.results, payloadCount: 1, payloadOutcomes: [outcome] };
  expect(Boolean(resolveConfirmedDeliveryEvidence(batch, destination))).toBe(confirmed);
});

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
      const outcome = await sentOutcome(result, destination);
      const batch = { results: outcome.results, payloadCount: 1, payloadOutcomes: [outcome] };
      expect(Boolean(resolveConfirmedDeliveryEvidence(batch, destination))).toBe(expected);
      expect(deliveryPlacementMatchesContext(outcome.reportedPlacement, destination)).toBe(false);
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  },
);

it("keeps Teams placement verification after the sending scope ends", async () => {
  const userId = "00000000-0000-4000-8000-000000000001";
  const conversationId = "a:personal-chat";
  const route = { accountId: "work", conversationId, userId };
  const threadedRoute = {
    accountId: "work",
    conversationId: "19:channel@thread.tacv2",
    threadId: "42",
  };
  const cases = [
    { name: "bound user", confirmed: true },
    { name: "explicit conversation", to: "conversation:" + conversationId, confirmed: true },
    {
      name: "missing actual thread",
      to: "conversation:" + conversationId,
      threadId: 42,
      confirmed: false,
    },
    {
      name: "matching actual thread",
      to: "conversation:" + threadedRoute.conversationId,
      target: threadedRoute.conversationId,
      threadId: 42,
      route: threadedRoute,
      confirmed: true,
    },
    {
      name: "different actual thread",
      to: "conversation:" + threadedRoute.conversationId,
      target: threadedRoute.conversationId,
      threadId: 43,
      route: threadedRoute,
      confirmed: false,
    },
    {
      name: "Graph channel",
      to: "graph-team/" + threadedRoute.conversationId,
      target: threadedRoute.conversationId,
      threadId: 42,
      route: threadedRoute,
      confirmed: true,
    },
    {
      name: "Graph embedded thread",
      to: "graph-team/" + threadedRoute.conversationId + ";messageid=42",
      target: threadedRoute.conversationId,
      route: threadedRoute,
      confirmed: true,
    },
    {
      name: "different embedded thread",
      to: "graph-team/" + threadedRoute.conversationId + ";messageid=43",
      target: threadedRoute.conversationId,
      route: threadedRoute,
      confirmed: false,
    },
    {
      name: "implicit channel thread",
      to: "conversation:" + threadedRoute.conversationId,
      target: threadedRoute.conversationId,
      route: threadedRoute,
      confirmed: true,
    },
    { name: "another account", accountId: "other", confirmed: false },
    { name: "another user", to: "user:other", confirmed: false },
    { name: "another chat", target: "a:other-chat", confirmed: false },
    { name: "unbound user", route: { ...route, userId: undefined }, confirmed: false },
    { name: "missing platform ID", messageId: "unknown", confirmed: false },
    { name: "mixed receipt", extraTarget: "a:other-chat", confirmed: false },
  ];
  for (const scenario of cases) {
    const destination = {
      channel: "msteams" as const,
      to: scenario.to ?? "user:" + userId,
      accountId: scenario.accountId ?? "work",
      threadId: scenario.threadId,
    };
    const messageId = scenario.messageId ?? "accepted";
    const targets = [
      scenario.target ?? conversationId,
      ...(scenario.extraTarget ? [scenario.extraTarget] : []),
    ];
    const result: OutboundDeliveryResult = {
      channel: "msteams",
      messageId,
      receipt: createMessageReceiptFromOutboundResults({
        results: targets.map((target, index) => ({
          channel: "msteams",
          messageId: index ? "second" : messageId,
          conversationId: target,
          meta: { msteamsPreparedRoute: scenario.route ?? route },
        })),
      }),
    };
    const outcome = await sentOutcome(result, destination);
    const batch = { results: outcome.results, payloadCount: 1, payloadOutcomes: [outcome] };
    const lookup = vi
      .spyOn(publicArtifacts, "loadOptionalBundledChannelPublicArtifact")
      .mockReturnValue(undefined);
    try {
      expect(Boolean(resolveConfirmedDeliveryEvidence(batch, destination)), scenario.name).toBe(
        scenario.confirmed,
      );
    } finally {
      lookup.mockRestore();
    }
  }
});

it("does not confirm two source payloads from one acknowledged index", async () => {
  const outcome = await sentOutcome({ channel: "line", messageId: "accepted" });
  expect(
    resolveConfirmedDeliveryEvidence(
      { results: outcome.results, payloadCount: 2, payloadOutcomes: [outcome, outcome] },
      { channel: "line", to: "recipient" },
    ),
  ).toBeUndefined();
});
