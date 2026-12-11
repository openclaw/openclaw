import { expect, it } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import type { OutboundDeliveryResult } from "./deliver-types.js";
import { hasConfirmedDeliveryEvidence } from "./delivery-completion.js";
import {
  captureDeliveryPlacementEvidence,
  deliveryPlacementMatchesContext,
} from "./delivery-placement-evidence.js";

it.each([
  "omitted-topic",
  "wrong-topic",
  "wrong-chat",
  "wrong-channel",
  "mutated-receipt",
  "identityless",
])("confirms Cron receipt placement without changing pending-final matching: %s", async (kind) => {
  const previous = captureActivePluginRegistrySnapshot();
  try {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    const destination = { channel: "telegram", to: "987654:topic:71" };
    const result: OutboundDeliveryResult = {
      channel: kind === "wrong-channel" ? "matrix" : "telegram",
      messageId: kind === "identityless" ? "" : "confirmed-1",
      target: {
        kind: "chat",
        id: kind === "wrong-chat" || kind === "mutated-receipt" ? "987655" : "987654",
      },
      ...(kind === "wrong-topic"
        ? {
            receipt: {
              platformMessageIds: ["confirmed-1"],
              parts: [{ platformMessageId: "confirmed-1", kind: "text", index: 0, threadId: "72" }],
              threadId: "72",
              sentAt: 1000,
            },
          }
        : {}),
    };
    const reportedPlacement = captureDeliveryPlacementEvidence(result);
    if (kind === "mutated-receipt") {
      result.target = { kind: "chat", id: "987654" };
    }
    expect(
      hasConfirmedDeliveryEvidence(
        {
          results: [result],
          payloadCount: 1,
          payloadOutcomes: [{ index: 0, status: "sent", results: [result], reportedPlacement }],
        },
        destination,
      ),
    ).toBe(kind === "omitted-topic");
    expect(deliveryPlacementMatchesContext(reportedPlacement, destination)).toBe(false);
  } finally {
    restoreActivePluginRegistrySnapshot(previous);
  }
});
