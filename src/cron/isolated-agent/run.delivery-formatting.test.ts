import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as harness from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await harness.loadRunCronIsolatedAgentTurn();

const cfg: OpenClawConfig = {
  channels: {
    telegram: { accounts: { rich: { richMessages: true }, plain: { richMessages: false } } },
  },
};

const { bootstrapOutboundChannelPluginMock } = vi.hoisted(() => ({
  bootstrapOutboundChannelPluginMock: vi.fn(),
}));
vi.mock("../../infra/outbound/channel-bootstrap.runtime.js", () => ({
  bootstrapOutboundChannelPlugin: bootstrapOutboundChannelPluginMock,
  bootstrapOutboundChannelPluginAsync: bootstrapOutboundChannelPluginMock,
}));

function bootstrapTelegramWithFormattingHints() {
  bootstrapOutboundChannelPluginMock.mockReturnValue(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({
            id: "telegram",
            label: "Telegram",
            config: {
              listAccountIds: (config: OpenClawConfig) =>
                Object.keys(config.channels?.telegram?.accounts ?? {}),
            },
          }),
          outbound: { deliveryMode: "direct", sendText: async () => ({ messageId: "1" }) },
          agentPrompt: {
            inboundFormattingHints: (params: { cfg: OpenClawConfig; accountId?: string | null }) =>
              params.cfg.channels?.telegram?.accounts?.[params.accountId ?? ""]?.richMessages
                ? { text_markup: "markdown_telegram_rich", rules: ["Telegram rich ON."] }
                : { text_markup: "markdown", rules: ["Telegram rich OFF."] },
          },
        },
      },
    ]),
  );
}

describe("runCronIsolatedAgentTurn delivery formatting hints", () => {
  setupRunCronIsolatedAgentTurnSuite();
  beforeEach(() => {
    resetPluginRuntimeStateForTest();
    bootstrapTelegramWithFormattingHints();
  });

  afterEach(resetPluginRuntimeStateForTest);

  it("sends the verified learning failure instead of the model's unverified success", async () => {
    harness.mockRunCronFallbackPassthrough();
    const delivery = { mode: "announce", channel: "telegram", to: "-100123" };
    harness.resolveCronDeliveryPlanMock.mockReturnValue({ requested: true, ...delivery });
    harness.resolveDeliveryTargetMock.mockResolvedValue({
      ...delivery,
      ok: true,
      mode: "explicit",
    });
    const message =
      "Settings:\n- Conversations: active only, from any time.\n- Keep caught up: continue while work remains and wake on new chat activity.\n";
    const helpers = await vi.importActual<typeof import("./helpers.js")>("./helpers.js");
    harness.resolveCronPayloadOutcomeMock.mockImplementationOnce(helpers.resolveCronPayloadOutcome);
    harness.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Scribe status: on — 8 learned, 0 skipped, 0 incomplete, 12 remaining" }],
      meta: { durationMs: 1 },
    });
    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        cfg,
        message,
        job: makeIsolatedAgentJobFixture({
          delivery,
          declarationKey: "knowledge:scribe:conversations",
          payload: { kind: "agentTurn", message },
        }),
      }),
    );
    expect(harness.dispatchCronDeliveryMock.mock.calls[0]?.[0]).toMatchObject({
      deliveryRequested: true,
      deliveryPayloads: [{ text: "Learning could not verify progress. Check Recent runs." }],
      undeliveredRunStatus: "error",
    });
    expect(result).toMatchObject({
      status: "error",
      error: "Learning could not verify progress. Check Recent runs.",
    });
  });
  it("gives an announce run the rich account's formatting contract", async () => {
    harness.mockRunCronFallbackPassthrough();
    const delivery = { mode: "announce", channel: "telegram", to: "-100123", accountId: "rich" };
    harness.resolveCronDeliveryPlanMock.mockReturnValue({ requested: true, ...delivery });
    harness.resolveDeliveryTargetMock.mockResolvedValue({
      ...delivery,
      ok: true,
      threadId: 7,
      mode: "explicit",
    });
    await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        cfg,
        job: makeIsolatedAgentJobFixture({ delivery }),
      }),
    );
    const prompt = harness.runEmbeddedAgentMock.mock.calls[0]?.[0].extraSystemPrompt;
    expect(prompt?.split("### Delivery Format")).toHaveLength(2);
    expect(prompt).toContain('"schema": "openclaw.delivery_format.v1"');
    expect(prompt).toContain('"text_markup": "markdown_telegram_rich"');
    expect(prompt).toContain("Telegram rich ON.");
  });
});
