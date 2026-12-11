import { expect, it } from "vitest";
import { markdownToSignalText } from "../../../extensions/signal/api.js";
import { markdownToTelegramHtml } from "../../../extensions/telegram/api.js";
import { createOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import type { ReplyPayload } from "../reply-payload.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import { createFollowupPayloadPreparer } from "./followup-delivery-payloads.js";

const failure: ReplyPayload = {
  isError: true,
  text: "Private provider diagnostic",
  failure: { provider: "openai", failoverReason: "billing" },
};

it.each(["telegram", "slack", "discord", "signal"])(
  "renders the effective %s destination on raw outbound",
  (surface) => {
    const [planned] = createOutboundPayloadPlan([failure], { surface });
    expect(planned?.payload.text).toBe(
      (surface === "signal" ? "" : "> ") +
        "OpenAI reported a billing problem with the account OpenClaw uses.",
    );
  },
);

it.each([
  ["telegram", "https://gateway.example", "default"],
  ["slack", "https://gateway.example", "default"],
  ["discord", "https://gateway.example", "default"],
  ["signal", "https://gateway.example", "agent"],
  ["signal", "https://192.168.1.1", "default"],
  ["signal", "http://localhost:18789", "default"],
  ["signal", undefined, "default"],
] as const)(
  "prepares %s recovery at the first final reply boundary",
  async (channel, origin, owner) => {
    const [payload] = (
      await buildReplyPayloads({
        payloads: [failure],
        blockStreamingEnabled: false,
        blockReplyPipeline: null,
        replyToMode: "off",
        // Deliberately different: reply threading is not the encoder destination.
        originatingChannel: "discord",
        providerNotice: {
          channel,
          cfg: { gateway: { publicOrigin: origin, controlUi: { basePath: "/control" } } },
          allowedRecovery: ["switch_model"],
          fallbackSetting: owner === "agent" ? { agentId: "writer" } : {},
        },
      })
    ).replyPayloads;
    const text = payload?.text ?? "";
    expect(text).not.toContain("Private provider diagnostic");
    expect(text).toContain("Send /model to choose another model, or ");
    const fallbackUrl =
      "https://gateway.example/control/settings/model-providers#agents.defaults.model.fallbacks";
    if (channel === "telegram") {
      expect(markdownToTelegramHtml(text)).toContain(
        '<a href="' + fallbackUrl + '">set up a fallback model</a>',
      );
    } else if (channel === "slack" || channel === "discord") {
      expect(text).toContain("[set up a fallback model](<" + fallbackUrl + ">)");
    } else if (owner === "agent") {
      expect(markdownToSignalText(text).text).toContain(
        "set up a fallback model: https://gateway.example/control/settings/agents/writer#agent.model.fallbacks",
      );
    } else {
      expect(markdownToSignalText(text).text).toContain(
        "set up a fallback model in Settings → Models → More settings → Fallback model.",
      );
      expect(text).not.toMatch(/https?:\/\//);
    }
  },
);

it("does not freeze a queued reply before the actual outbound path formats it", () => {
  const prepared = createFollowupPayloadPreparer({
    cfg: {},
    originatingChannel: "signal",
    originatingReplyToMode: "off",
  })([failure]);
  const [telegramPlan] = createOutboundPayloadPlan(prepared, { surface: "telegram" });
  expect(telegramPlan?.payload.text).toMatch(/^> .* reported a billing problem/);
  expect(telegramPlan?.payload.text).not.toMatch(
    /Private provider diagnostic|\/model|Settings|https?:/,
  );
});

it.each(["auth", "auth_permanent"] as const)(
  "does not reuse fallback or sign-in actions for %s",
  async (failoverReason) => {
    const [payload] = (
      await buildReplyPayloads({
        payloads: [{ ...failure, failure: { provider: "openai", failoverReason } }],
        blockStreamingEnabled: false,
        blockReplyPipeline: null,
        replyToMode: "off",
        providerNotice: {
          channel: "telegram",
          cfg: { gateway: { publicOrigin: "https://gateway.example" } },
          allowedRecovery: ["switch_model"],
          fallbackSetting: {},
        },
      })
    ).replyPayloads;
    expect(payload?.text).toMatch(/^> /);
    expect(payload?.text).not.toMatch(
      /Private provider diagnostic|\/(model|login)|Settings|https?:/,
    );
  },
);
