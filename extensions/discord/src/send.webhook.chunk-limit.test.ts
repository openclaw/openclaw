import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chunkDiscordTextWithMode } from "./chunk.js";
import { maybeSendBindingMessage } from "./monitor/thread-bindings.discord-api.js";
import type { ThreadBindingRecord } from "./monitor/thread-bindings.types.js";
import {
  createDiscordOutboundHoisted,
  installDiscordOutboundModuleSpies,
  mockDiscordBoundThreadManager,
  resetDiscordOutboundMocks,
} from "./outbound-adapter.test-harness.js";
import { discordOutbound } from "./outbound-payload.js";
import { sendWebhookMessageDiscord } from "./send.webhook.js";

const realWebhookSend = sendWebhookMessageDiscord;
const hoisted = createDiscordOutboundHoisted();
await installDiscordOutboundModuleSpies(hoisted);

async function withWebhookServer(
  reply: (content: string, index: number) => { status?: number; body: unknown },
  run: (contents: string[], references: Array<string | undefined>) => Promise<void>,
) {
  const contents: string[] = [];
  const references: Array<string | undefined> = [];
  await withServer(
    (request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (part: string) => {
        body += part;
      });
      request.on("end", () => {
        const { content, message_reference } = JSON.parse(body) as {
          content: string;
          message_reference?: { message_id: string };
        };
        references.push(message_reference?.message_id);
        contents.push(content);
        const next = reply(content, contents.length);
        response.writeHead(next.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify(next.body));
      });
    },
    async (baseUrl) => {
      const realFetch = globalThis.fetch.bind(globalThis);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
        const original =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const target = new URL(original);
        target.protocol = "http:";
        target.host = new URL(baseUrl).host;
        return realFetch(target, init);
      });
      try {
        await run(contents, references);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );
}

const config = (mentionAliases?: Record<string, string>): OpenClawConfig => ({
  channels: { discord: { token: "Bot test-token", mentionAliases } },
});
const cfg = config();
const webhookOpts = { cfg, webhookId: "fixture", webhookToken: "fixture-token" };
const accepted = (_content: string, index: number) => ({
  body: { id: String(index), channel_id: "thread-1" },
});
function sendBound(
  text: string,
  sendConfig = config(),
  onDeliveryResult?: Parameters<
    NonNullable<typeof discordOutbound.sendText>
  >[0]["onDeliveryResult"],
) {
  mockDiscordBoundThreadManager(hoisted);
  return discordOutbound.sendText?.({
    cfg: sendConfig,
    to: "channel:parent-1",
    threadId: "thread-1",
    text,
    onDeliveryResult,
    onPlatformSendDispatch: async () => {},
  });
}

describe("Discord webhook delivery", () => {
  beforeEach(() => {
    resetDiscordOutboundMocks(hoisted);
    hoisted.sendWebhookMessageDiscordMock.mockImplementation((...args) =>
      realWebhookSend(...(args as Parameters<typeof realWebhookSend>)),
    );
  });

  it("leaves already-planned tall webhook text intact when chunk options are omitted", async () => {
    const text = Array.from({ length: 20 }, (_, index) => `line-${index}`).join("\n");
    await withWebhookServer(accepted, async (contents, references) => {
      await realWebhookSend(text, webhookOpts);
      expect(contents).toEqual([text]);
      expect(references).toEqual([undefined]);
    });
  });

  it("returns every post ID for a direct bound-thread send with tables disabled", async () => {
    const text = `| Key | Value |\n| --- | --- |\n| notes | ${"x".repeat(2000)} |`;
    await withWebhookServer(accepted, async (contents) => {
      const result = await sendBound(text, {
        channels: { discord: { markdown: { tables: "off" } } },
      });
      expect(contents.length).toBeGreaterThan(1);
      expect(result?.receipt?.platformMessageIds).toEqual(contents.map((_, i) => String(i + 1)));
    });
  });

  it("keeps all webhook receipt IDs for unconverted payload text under a custom limit", async () => {
    const text = `Options: A | B - choose one\n${"x".repeat(100)}`;
    await withWebhookServer(accepted, async (contents) => {
      mockDiscordBoundThreadManager(hoisted);
      const result = await discordOutbound.sendPayload?.({
        cfg,
        to: "channel:parent-1",
        threadId: "thread-1",
        text,
        payload: { text },
        formatting: { textLimit: 40 },
      });
      expect(contents.length).toBeGreaterThan(1);
      expect(contents.every((content) => content.length <= 40)).toBe(true);
      expect(result?.receipt?.platformMessageIds).toEqual(contents.map((_, i) => String(i + 1)));
    });
  });

  it("resolves punctuated mentions outside code through bound-thread persona delivery", async () => {
    const text = "Example: `first\n@alice.`\nPlease review @alice. then `notify @alice.";
    await withWebhookServer(accepted, async (contents) => {
      await sendBound(text, config({ alice: "123456789" }));
      expect(contents).toEqual([
        "Example: `first\n@alice.`\nPlease review <@123456789>. then `notify @alice.",
      ]);
      expect(hoisted.sendMessageDiscordMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    { label: "reasoning", text: `Reasoning:\n_${"a".repeat(4000)}_`, aliases: undefined },
    {
      label: "expanded mention",
      text: `${"a".repeat(1995)} @ops`,
      aliases: { ops: "123456789012345678" },
    },
  ])(
    "sends only transport-sized $label chunks to the real HTTP adapter",
    async ({ text, aliases }) => {
      await withWebhookServer(
        (content, index) =>
          content.length > 2000
            ? { status: 400, body: { code: 50035, message: "Invalid Form Body" } }
            : accepted(content, index),
        async (contents) => {
          const chunks = chunkDiscordTextWithMode(text, {
            chunkMode: "length",
            maxChars: 2000,
            maxLines: 50,
          });
          const receipts: string[] = [];
          const progress: string[] = [];
          for (const chunk of chunks) {
            const result = await realWebhookSend(chunk, {
              cfg: config(aliases),
              webhookId: "123",
              webhookToken: "test-token",
              threadId: "thread-1",
              wait: true,
              onDeliveryResult: (part) => {
                progress.push(part.messageId);
              },
            });
            receipts.push(...(result.receipt?.platformMessageIds ?? []));
          }
          expect(contents.join("")).toBe(
            aliases ? `${"a".repeat(1995)} <@123456789012345678>` : chunks.join(""),
          );
          expect(contents.length).toBeGreaterThan(1);
          expect(contents.every((content) => content.length <= 2000)).toBe(true);
          expect(receipts).toEqual(contents.map((_, index) => String(index + 1)));
          expect(progress).toEqual(receipts);
        },
      );
    },
  );

  it("does not replay an ambiguous binding notification", async () => {
    await withWebhookServer(
      () => ({ status: 503, body: { message: "response lost after commit" } }),
      async (contents) => {
        const record = {
          accountId: "default",
          channelId: "parent-1",
          threadId: "thread-1",
          targetKind: "subagent",
          targetSessionKey: "agent:main:subagent:fixture",
          agentId: "main",
          boundBy: "fixture",
          boundAt: 1,
          lastActivityAt: 1,
          webhookId: "wh-1",
          webhookToken: "synthetic-token",
        } satisfies ThreadBindingRecord;
        await maybeSendBindingMessage({ cfg, record, text: "send once" });
        expect(contents).toEqual(["send once"]);
        expect(hoisted.sendMessageDiscordMock).not.toHaveBeenCalled();
      },
    );
  });

  it("retains an accepted chunk without replaying it when a later webhook chunk is rejected", async () => {
    const onDeliveryResult = vi.fn();
    await withWebhookServer(
      (_content, index) =>
        index === 1
          ? { body: { id: "accepted-1", channel_id: "thread-1" } }
          : { status: 404, body: { code: 10015, message: "Unknown Webhook" } },
      async (contents) => {
        await expect(sendBound("x".repeat(2001), cfg, onDeliveryResult)).rejects.toThrow(
          "Unknown Webhook",
        );
        expect(contents.map((content) => content.length)).toEqual([2000, 1]);
        expect(onDeliveryResult).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            channel: "discord",
            messageId: "accepted-1",
            target: { kind: "channel", id: "thread-1" },
            receipt: expect.objectContaining({ platformMessageIds: ["accepted-1"] }),
          }),
        );
        expect(hoisted.sendMessageDiscordMock).not.toHaveBeenCalled();
      },
    );
  });
});
