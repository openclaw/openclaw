import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { learningProgress } from "../../agents/knowledge-scribe-scope.js";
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

  it.each([true, false])(
    "delivers the full learning announcement only when verified: %s",
    async (verified) => {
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
      harness.resolveCronPayloadOutcomeMock.mockImplementationOnce(
        helpers.resolveCronPayloadOutcome,
      );
      const report = "Scribe status: on — 8 learned, 0 skipped, 0 incomplete, 12 remaining";
      const payloads = [
        { text: "requested details", isReasoning: true },
        { text: report, mediaUrl: "https://example.invalid/report.png" },
      ];
      harness.runEmbeddedAgentMock.mockResolvedValueOnce({ payloads, meta: { durationMs: 1 } });
      const result = await learningProgress.run(
        verified ? { report, advanced: true, remaining: 12 } : {},
        () =>
          runCronIsolatedAgentTurn(
            makeIsolatedAgentParamsFixture({
              cfg,
              message,
              job: makeIsolatedAgentJobFixture({
                delivery,
                declarationKey: "knowledge:scribe:conversations",
                payload: { kind: "agentTurn", message, includeReasoning: true },
              }),
            }),
          ),
      );
      const error = "Learning could not verify progress. Check Recent runs.";
      const status = verified ? "ok" : "error";
      expect(harness.dispatchCronDeliveryMock.mock.calls[0]?.[0]).toMatchObject({
        deliveryRequested: true,
        deliveryPayloads: verified ? payloads : [{ text: error }],
        undeliveredRunStatus: status,
      });
      expect(result).toMatchObject(verified ? { status, summary: report } : { status, error });
    },
  );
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
