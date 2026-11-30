import { describe, expect, it } from "vitest";
import { discordPlugin } from "../../extensions/discord/api.js";
import { slackPlugin } from "../../extensions/slack/api.js";
import { telegramPlugin } from "../../extensions/telegram/api.js";
import type { ChannelOutboundAdapter } from "../../src/channels/plugins/outbound.types.js";
import { renderPresentationForDelivery } from "../../src/channels/plugins/outbound/presentation-delivery.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { buildNotificationChatPayload } from "../../src/gateway/notification-presentation.js";

const URL = "https://claw.example/chat/research/thread%2E1";
const payload = buildNotificationChatPayload({
  copy: {
    title: "Fix login redirect",
    body: "Fixed the redirect loop and pushed the branch. Nothing is needed from you.",
  },
  url: URL,
});

/** Slack's outbound normalization runs before rendering in real delivery. */
async function deliverThroughSlack(input: typeof payload) {
  const outbound = slackPlugin.outbound!;
  const normalized = outbound.normalizePayload
    ? await outbound.normalizePayload({ payload: input } as never)
    : input;
  return await deliverThrough(outbound, normalized as typeof payload);
}

/** The same handler shape the outbound delivery owner builds from a channel's adapter. */
async function deliverThrough(
  outbound: ChannelOutboundAdapter | undefined,
  input: typeof payload = payload,
) {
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
    input,
  );
}

describe("notification chat payload across channels", () => {
  it("authors fallback text with the same content as the presentation", () => {
    expect(payload.text).toBe(
      [
        "Fix login redirect",
        "Fixed the redirect loop and pushed the branch. Nothing is needed from you.",
        URL,
      ].join("\n"),
    );
  });

  it("renders Slack blocks: a bold linked title section, then the body", async () => {
    const rendered = await deliverThroughSlack(payload);
    const slack = rendered.channelData?.slack as {
      renderedPresentationSegments?: Array<{
        kind: string;
        blocks: Array<Record<string, unknown>>;
      }>;
    };
    expect(slack.renderedPresentationSegments).toHaveLength(1);
    const blocks = slack.renderedPresentationSegments?.[0]?.blocks;
    expect(blocks?.map((block) => block.type)).toEqual(["section", "section"]);
    expect(blocks?.[0]).toMatchObject({
      text: { type: "mrkdwn", text: `*<${URL}|Fix login redirect>*` },
    });
    expect(blocks?.[1]).toMatchObject({
      text: {
        type: "mrkdwn",
        text: "Fixed the redirect loop and pushed the branch. Nothing is needed from you.",
      },
    });
    expect(rendered.presentation).toBeUndefined();
  });

  it("encodes link delimiters in title URLs for Slack and Discord", async () => {
    const tricky = buildNotificationChatPayload({
      copy: { title: "Notice", body: "Body." },
      url: "https://claw.example/a|b>c",
    });
    const slack = JSON.stringify((await deliverThroughSlack(tricky)).channelData?.slack);
    expect(slack).toContain("*<https://claw.example/a%7Cb%3Ec|Notice>*");
    const discord = JSON.stringify(
      (await deliverThrough(discordPlugin.outbound, tricky)).channelData,
    );
    expect(discord).toContain("**[Notice](<https://claw.example/a|b%3Ec>)**");
  });

  it("renders Telegram text with a bold linked title and no buttons", async () => {
    const rendered = await deliverThrough(telegramPlugin.outbound);
    expect(rendered.text).toBe(
      [
        `<b><a href="${URL}">Fix login redirect</a></b>`,
        "Fixed the redirect loop and pushed the branch. Nothing is needed from you.",
      ].join("\n\n"),
    );
    expect(rendered.channelData?.telegram).toBeUndefined();
    expect(rendered.presentation).toBeUndefined();
  });

  it("renders Discord components with a bold markdown title link", async () => {
    const rendered = await deliverThrough(discordPlugin.outbound);
    const serialized = JSON.stringify(rendered.channelData?.discord);
    expect(serialized).toContain(JSON.stringify(`**[Fix login redirect](<${URL}>)**`).slice(1, -1));
    expect(serialized).not.toContain("button");
    expect(rendered.presentation).toBeUndefined();
  });

  it("keeps the link after the blocks on a channel that cannot link a title", async () => {
    const rendered = await renderPresentationForDelivery(
      {
        presentationCapabilities: { supported: true },
        renderPresentation: async (adapted) => ({ text: JSON.stringify(adapted.presentation) }),
      },
      payload,
    );
    expect(JSON.parse(rendered.text ?? "")).toEqual({
      title: "Fix login redirect",
      blocks: [
        {
          type: "text",
          text: "Fixed the redirect loop and pushed the branch. Nothing is needed from you.",
        },
        { type: "text", text: URL },
      ],
    });
  });

  it("sends the authored text verbatim on a channel without presentation support", async () => {
    const rendered = await deliverThrough(undefined);
    expect(rendered).toEqual({ text: payload.text });
  });
});
