import { describe, expect, it } from "vitest";
import { discordPlugin } from "../../extensions/discord/api.js";
import { slackPlugin } from "../../extensions/slack/api.js";
import { telegramPlugin } from "../../extensions/telegram/api.js";
import type { ChannelOutboundAdapter } from "../../src/channels/plugins/outbound.types.js";
import { renderPresentationForDelivery } from "../../src/channels/plugins/outbound/presentation-delivery.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { buildNotificationChatPayload } from "../../src/gateway/notification-presentation.js";

const payload = buildNotificationChatPayload({
  category: "agent-finished",
  copy: {
    title: "OpenClaw agent finished",
    body: "Fix login redirect: Fixed the redirect loop and pushed the branch. Nothing is needed from you.",
  },
  contextLabels: ["research", "Fix login redirect"],
  url: "https://claw.example/chat/research/thread%2E1",
});

/** The same handler shape the outbound delivery owner builds from a channel's adapter. */
async function deliverThrough(outbound: ChannelOutboundAdapter | undefined) {
  const cfg = {} as OpenClawConfig;
  return await renderPresentationForDelivery(
    {
      presentationCapabilities: outbound?.resolvePresentationCapabilities
        ? outbound.resolvePresentationCapabilities({ cfg })
        : outbound?.presentationCapabilities,
      renderPresentation: outbound?.renderPresentation
        ? async (rendered, sourcePresentation) =>
            await outbound.renderPresentation!({
              payload: rendered,
              presentation: rendered.presentation,
              sourcePresentation,
              ctx: { cfg, to: "user:U1", text: rendered.text ?? "", payload: rendered },
            })
        : undefined,
    },
    payload,
  );
}

describe("notification chat payload across channels", () => {
  it("authors fallback text with the same content as the presentation", () => {
    expect(payload.text).toBe(
      [
        "OpenClaw agent finished",
        "research",
        "Fix login redirect: Fixed the redirect loop and pushed the branch. Nothing is needed from you.",
        "Open in OpenClaw: https://claw.example/chat/research/thread%2E1",
      ].join("\n"),
    );
  });

  it("renders Slack blocks: header, context, section and a link button", async () => {
    const rendered = await deliverThrough(slackPlugin.outbound);
    const slack = rendered.channelData?.slack as {
      renderedPresentationSegments?: Array<{
        kind: string;
        blocks: Array<Record<string, unknown>>;
      }>;
    };
    expect(slack.renderedPresentationSegments).toHaveLength(1);
    const blocks = slack.renderedPresentationSegments?.[0]?.blocks;
    expect(blocks?.map((block) => block.type)).toEqual(["header", "context", "section", "actions"]);
    expect(blocks?.[0]).toMatchObject({
      text: { type: "plain_text", text: "OpenClaw agent finished" },
    });
    expect(blocks?.[1]).toMatchObject({ elements: [{ type: "mrkdwn", text: "research" }] });
    expect(blocks?.[3]).toMatchObject({
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Open in OpenClaw" },
          url: "https://claw.example/chat/research/thread%2E1",
        },
      ],
    });
    expect(rendered.presentation).toBeUndefined();
  });

  it("renders Telegram text with an inline URL button", async () => {
    const rendered = await deliverThrough(telegramPlugin.outbound);
    expect(rendered.text).toContain("OpenClaw agent finished");
    expect(rendered.text).toContain("Fixed the redirect loop");
    expect(JSON.stringify(rendered.channelData?.telegram)).toContain(
      "https://claw.example/chat/research/thread%2E1",
    );
    expect(rendered.presentation).toBeUndefined();
  });

  it("renders Discord components with a link button", async () => {
    const rendered = await deliverThrough(discordPlugin.outbound);
    const serialized = JSON.stringify(rendered.channelData?.discord);
    expect(serialized).toContain("OpenClaw agent finished");
    expect(serialized).toContain("Open in OpenClaw");
    expect(serialized).toContain("https://claw.example/chat/research/thread%2E1");
    expect(rendered.presentation).toBeUndefined();
  });

  it("sends the authored text verbatim on a channel without presentation support", async () => {
    const rendered = await deliverThrough(undefined);
    expect(rendered).toEqual({ text: payload.text });
  });
});
