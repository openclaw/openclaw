import { json } from "node:stream/consumers";
import type { messagingApi } from "@line/bot-sdk";
import {
  adaptMessagePresentationForChannel,
  type MessagePresentation,
} from "openclaw/plugin-sdk/interactive-runtime";
import { chunkText } from "openclaw/plugin-sdk/reply-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, aroundEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginRuntime, ReplyPayload } from "../api.js";
import { deliverLineAutoReply } from "./auto-reply-delivery.js";
import { baseDeliveryParams, createDeps } from "./auto-reply-delivery.test-helpers.js";
import { createImageCard } from "./flex-templates/basic-cards.js";
import { processLineMessage } from "./markdown-to-line.js";
import { lineOutboundAdapter } from "./outbound.js";
import { recordLineQuoteToken } from "./quote-tokens.js";
import { LINE_PRESENTATION_CAPABILITIES, prepareLineReplyPayload } from "./rich-messages.js";
import { setLineRuntime } from "./runtime.js";
import { pushMessagesLine, replyMessageLine } from "./send.js";
import { createFlexMessage } from "./template-messages.js";
import type { LineChannelData } from "./types.js";

type WireMessage = {
  type: string;
  text?: string;
  altText?: string;
  template?: messagingApi.Template;
  actions?: messagingApi.ImagemapAction[];
  video?: messagingApi.ImagemapVideo;
  quickReply?: { items: Array<{ action: { label: string; text?: string; data?: string } }> };
};

type RecordedLineApiRequest = {
  path: string;
  authorization: string;
  body: {
    to?: string;
    replyToken?: string;
    messages: WireMessage[];
  };
};

const LINE_TEST_CFG = { channels: { line: { accounts: { default: {} } } } };

const recordChannelActivityMock = vi.hoisted(() => vi.fn());

// mock-isolation: Pin reads to loopback configuration, not the operator runtime.
vi.mock("openclaw/plugin-sdk/plugin-config-runtime", () => ({
  requireRuntimeConfig: vi.fn((cfg: unknown) => cfg ?? LINE_TEST_CFG),
}));

// mock-isolation: Pin the loopback account without loading operator accounts.
vi.mock("./accounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./accounts.js")>()),
  resolveLineAccount: vi.fn(() => ({ accountId: "default" })),
}));

// mock-isolation: Use the synthetic token without reading stored credentials.
vi.mock("./channel-access-token.js", () => ({
  resolveLineChannelAccessToken: vi.fn(() => "line-loopback-proof-token"),
}));

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", () => ({
  recordChannelActivity: recordChannelActivityMock,
}));

vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
    logVerbose: vi.fn(),
  };
});

// mock-isolation: Route transport to the owned loopback server without external DNS.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  resolvePinnedHostnameWithPolicy: vi.fn(async () => ({
    hostname: "api.line.me",
    addresses: ["127.0.0.1"],
  })),
}));

function wireText(messages: WireMessage[]) {
  return messages
    .filter((message) => message.type === "text")
    .map((message) => message.text)
    .join(" ");
}

function sendPayload(to: string, text: string, extra: Partial<ReplyPayload> = {}) {
  return lineOutboundAdapter.sendPayload!({
    to: `line:user:${to}`,
    text,
    payload: { text, ...extra },
    cfg: LINE_TEST_CFG,
  });
}

const continueReply = { items: [{ action: { label: "Continue", text: "Continue" } }] };

let requests: RecordedLineApiRequest[];
let loopbackOrigin: string;

aroundEach(async (runTest) => {
  await withServer(
    (request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const body = (await json(request)) as RecordedLineApiRequest["body"];
        const respond = (status: number, data: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(data));
        };
        requests.push({
          path: url.pathname,
          authorization: (request.headers.authorization as string) ?? "",
          body,
        });

        if (
          body.to === "UattachmentRecovery" &&
          body.messages.some(({ type }) => type === "template")
        ) {
          respond(400, { message: "invalid rich message" });
          return;
        }

        if (body.to === "UtestQuoteOnly" && requests.length === 1) {
          respond(400, { message: "Quote token is invalid" });
          return;
        }

        if (
          ((url.pathname === "/v2/bot/message/push" && body.to === "UtestAutoReplyRecovery") ||
            (url.pathname === "/v2/bot/message/reply" &&
              body.replyToken === "rejected-rich-reply")) &&
          body.messages.some((message) => message.type === "flex")
        ) {
          respond(400, { message: "invalid rich message" });
          return;
        }

        if (url.pathname === "/v2/bot/message/push" || url.pathname === "/v2/bot/message/reply") {
          respond(200, { sentMessages: body.messages.map((_, i) => ({ id: `loopback-${i}` })) });
          return;
        }

        respond(404, { message: "not found" });
      })().catch((error: unknown) => {
        response.writeHead(500, { "content-type": "text/plain" });
        response.end(String(error));
      });
    },
    async (baseUrl) => {
      loopbackOrigin = baseUrl;
      await runTest();
    },
  );
});

beforeEach(() => {
  requests = [];
  recordChannelActivityMock.mockReset();
  const originalFetch = globalThis.fetch;
  const loopbackFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);

    if (url.hostname === "api.line.me") {
      const redirectedUrl = new URL(`${url.pathname}${url.search}`, loopbackOrigin);
      return originalFetch(redirectedUrl.toString(), init);
    }

    return originalFetch(input, init);
  };
  vi.stubGlobal("fetch", Object.assign(loopbackFetch, { mock: {} }));
  setLineRuntime({
    channel: { text: { chunkText } },
  } as unknown as PluginRuntime);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  vi.doUnmock("openclaw/plugin-sdk/plugin-config-runtime");
  vi.doUnmock("./accounts.js");
  vi.doUnmock("./channel-access-token.js");
  vi.doUnmock("openclaw/plugin-sdk/channel-activity-runtime");
  vi.doUnmock("openclaw/plugin-sdk/runtime-env");
  vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
  vi.resetModules();
});

it.each([
  { name: "unset", channel: undefined, account: undefined, sizes: [5000, 1] },
  { name: "inherited", channel: 10, account: undefined, sizes: [10, 1] },
  { name: "account override", channel: 2, account: 7, sizes: [7, 1] },
  { name: "channel cap", channel: 6000, account: undefined, sizes: [5000, 1] },
  { name: "account cap", channel: 3, account: 9000, sizes: [5000, 1] },
] as const)("applies the $name text limit to push and inbound reply bodies", async (testCase) => {
  const cfg = {
    channels: {
      line: {
        textChunkLimit: testCase.channel,
        accounts: { work: { textChunkLimit: testCase.account } },
      },
    },
  };
  const text = "x".repeat(testCase.sizes[0] + 1);
  await lineOutboundAdapter.sendPayload!({
    cfg,
    accountId: "work",
    to: "line:user:Ulimit",
    text,
    payload: { text },
  });
  await deliverLineAutoReply({
    ...baseDeliveryParams,
    cfg,
    accountId: "work",
    payload: { text },
    lineData: {},
  });
  for (const operation of ["push", "reply"]) {
    const batches = requests.filter(({ path }) => path === `/v2/bot/message/${operation}`);
    expect(batches).toHaveLength(1);
    const parts = batches.flatMap(({ body }) => body.messages.map((message) => message.text));
    expect(parts.map((part) => part?.length)).toEqual(testCase.sizes);
    expect(parts.join("")).toBe(text);
  }
});

it.each(["push", "reply", "rich push recovery"] as const)(
  "bounds the generated quick-reply text and puts both controls on the last part for %s",
  async (route) => {
    const cfg = { channels: { line: { textChunkLimit: 5 } } };
    const to = "line:user:UtestAutoReplyRecovery";
    const line = { quickReplies: ["One", "Two"] };
    if (route === "reply") {
      await deliverLineAutoReply({ ...baseDeliveryParams, cfg, to, payload: {}, lineData: line });
    } else {
      const text = route === "push" ? "" : "```js\nexample()\n```";
      const sending = lineOutboundAdapter.sendPayload!({
        cfg,
        to,
        text,
        payload: { text, channelData: { line } },
      });
      if (route === "push") {
        await sending;
      } else {
        await expect(sending).rejects.toMatchObject({ code: "CHANNEL_PARTIAL_DELIVERY" });
        expect(requests[0]?.body.messages).toMatchObject([{ type: "flex" }]);
      }
    }
    const sent = (route === "rich push recovery" ? requests.slice(1) : requests).flatMap(
      ({ body }) => body.messages,
    );
    expect(sent.map(({ text }) => text).join("")).toBe("Options:\n- One\n- Two");
    expect(
      sent.every(
        ({ type, text }) =>
          type === "text" && typeof text === "string" && text.length > 0 && text.length <= 5,
      ),
    ).toBe(true);
    expect(sent.filter(({ quickReply }) => quickReply)).toEqual([sent.at(-1)]);
    expect(sent.at(-1)?.quickReply?.items.map(({ action }) => action.label)).toEqual([
      "One",
      "Two",
    ]);
  },
);

it.each([
  { name: "all-space", source: "`   `", value: "   " },
  { name: "oversized", source: `\`  ${"x".repeat(6000)}  \``, value: ` ${"x".repeat(6000)} ` },
  {
    name: "embedded oversized",
    source: `prefix \`  ${"x".repeat(6000)}  \` suffix`,
    value: `prefix  ${"x".repeat(6000)}  suffix`,
  },
])("retains the complete $name code cell on push and reply", async ({ source, value }) => {
  const rows = Array.from({ length: 12 }, (_, i) => `| row ${i} | ok |`);
  const table = ["| ID | Value |", "| --- | --- |", ...rows, `| last | ${source} |`].join("\n");
  const expected = [...rows.map((_, i) => `row ${i}\n• Value: ok`), `last\n• Value: ${value}`].join(
    "\n\n",
  );
  await sendPayload("Utable", table);
  createDeps({ processLineMessage, chunkText, pushMessagesLine, replyMessageLine });
  await deliverLineAutoReply({
    ...baseDeliveryParams,
    cfg: LINE_TEST_CFG,
    accountId: "default",
    payload: { text: table },
    lineData: {},
  });

  for (const operation of ["push", "reply"]) {
    const messages = requests
      .filter((request) => request.path === `/v2/bot/message/${operation}`)
      .flatMap((request) => request.body.messages);
    expect(
      messages.every((message) => message.type === "text" && (message.text?.length ?? 0) <= 5000),
    ).toBe(true);
    expect(messages.map((message) => message.text).join("")).toBe(expected);
  }
});

it.each([
  [2000, "  ", "flex"],
  [2000, "\n\n", "flex"],
  [2001, "  \n\n", "text"],
] as const)(
  "uses the displayed %i-unit fence body for card eligibility with suffix %j",
  async (size, suffix, kind) => {
    const displayed = "x".repeat(size);
    const literal = displayed + suffix;
    const text = "```ts\n" + literal + "\n```\n\nAfter";
    await deliverLineAutoReply({
      ...baseDeliveryParams,
      cfg: LINE_TEST_CFG,
      payload: { text },
      lineData: {},
    });
    expect(requests.map(({ path }) => path)).toEqual(["/v2/bot/message/reply"]);
    const messages = requests[0]?.body.messages ?? [];
    if (kind === "flex") {
      expect(messages).toMatchObject([
        {
          type: "flex",
          contents: {
            body: { contents: [{ text: "Code (ts)" }, { contents: [{ text: displayed }] }] },
          },
        },
        { type: "text", text: "After" },
      ]);
    } else {
      expect(messages.every((message) => message.type === "text")).toBe(true);
      expect(messages.map((message) => message.text).join("")).toBe(literal + "\n\nAfter");
    }
  },
);

it("trims a prose push chunk even when a later table retains code spaces", async () => {
  const prose = "p".repeat(4995);
  const table = ["| ID | Value |", "|---|---|", ...Array(13).fill("| next | `  go  ` |")].join(
    "\n",
  );
  await sendPayload("Umixed", `${prose}       next paragraph\n\n${table}`);
  const messages = requests.flatMap((request) => request.body.messages);
  expect(messages[0]?.text).toBe(prose);
  expect(messages.at(-1)?.text).toMatch(/• Value: {2}go $/);
});

it.each(["push", "reply"] as const)(
  "normalizes action contracts before %s HTTP delivery",
  async (operation) => {
    const link = {
      type: "uri",
      uri: "https://example.com",
      altUri: { desktop: "ftp://example.com" },
    } as const;
    const postback = {
      type: "postback",
      label: "Run",
      data: "",
      text: "Legacy",
      displayText: "Modern",
      fillInText: "x".repeat(301),
    } as const;
    const imageMessage = {
      type: "flex",
      altText: "Image",
      contents: createImageCard("https://example.com/image.png", "Image"),
    } satisfies messagingApi.FlexMessage;
    const messages: messagingApi.Message[] = [
      {
        type: "text",
        text: "Choose",
        quickReply: {
          items: [
            { action: { type: "message", label: "Missing text" } },
            { action: { type: "message", label: "", text: "blank" } },
            ...Array.from({ length: 14 }, (_, i) => ({
              action: { type: "message" as const, label: String(i), text: String(i) },
              imageUrl: "http://example.com/icon.png",
            })),
          ],
        },
      },
      { type: "text", text: "No buttons", quickReply: { items: [] } },
      imageMessage,
      {
        type: "template",
        altText: "Menu",
        template: {
          type: "buttons",
          text: "Choose",
          defaultAction: link,
          actions: [
            { type: "camera", label: "Camera" },
            postback,
            {
              type: "datetimepicker",
              label: "Date",
              data: "date",
              mode: "datetime",
              initial: "2026-02-30T12:00",
              min: "2026-06-01T10:00",
              max: "2026-06-01t09:00",
            },
            { type: "clipboard", label: "Copy", clipboardText: "" },
          ],
        },
      },
      {
        type: "imagemap",
        baseUrl: "https://example.com/map",
        altText: "Map",
        baseSize: { width: 1040, height: 1040 },
        actions: [
          {
            type: "uri",
            linkUri: "ftp://example.com",
            area: { x: 0, y: 0, width: 100, height: 100 },
          },
        ],
        video: {
          originalContentUrl: "https://example.com/video.mp4",
          previewImageUrl: "https://example.com/preview.png",
          area: { x: 0, y: 0, width: 100, height: 100 },
          externalLink: { linkUri: "https://example.com", label: "" },
        },
      },
    ];
    if (operation === "push") {
      await pushMessagesLine("U123", messages, { cfg: LINE_TEST_CFG });
    } else {
      await replyMessageLine("reply-token", messages, { cfg: LINE_TEST_CFG });
    }
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request).toMatchObject({
      authorization: "Bearer line-loopback-proof-token",
      path: "/v2/bot/message/" + operation,
    });
    const [quick, empty, image, menu, map] = request.body.messages;
    expect(quick?.quickReply?.items).toEqual(
      Array.from({ length: 13 }, (_, i) => ({
        type: "action",
        action: { type: "message", label: String(i), text: String(i) },
      })),
    );
    expect(empty).not.toHaveProperty("quickReply");
    expect(image).toEqual(imageMessage);
    if (
      menu?.type !== "template" ||
      menu.template?.type !== "buttons" ||
      map?.type !== "imagemap"
    ) {
      throw new Error("Expected menu and map");
    }
    expect(menu.template).not.toHaveProperty("defaultAction");
    expect(menu.template.actions).toEqual([
      { type: "message", label: "Unavailable", text: expect.stringContaining("quick replies") },
      { type: "postback", label: "Run", data: "", displayText: "Modern" },
      { type: "datetimepicker", label: "Date", data: "date", mode: "datetime" },
      { type: "message", label: "Unavailable", text: expect.stringContaining("clipboard") },
    ]);
    expect(map.actions).toHaveLength(2);
    expect(map.actions?.every((action) => action.type === "message")).toBe(true);
    expect(map.video).not.toHaveProperty("externalLink");
  },
);

it.each([
  { delivery: "reply", card: false },
  { delivery: "push", card: true },
])("carries every select through $delivery requests (card=$card)", async ({ delivery, card }) => {
  const selects = ["environment", "region", "version"].map((kind) => ({
    type: "select" as const,
    placeholder: `Which ${kind} should receive this deployment?`,
    options: Array.from({ length: 8 }, (_, index) => ({
      label: `${kind}-${index + 1} full deployment name`,
      action: { type: "command" as const, command: `/${kind} ${index + 1}` },
    })),
  }));
  const help = { type: "command", command: "/help" } as const;
  const presentation: MessagePresentation = {
    title: "Deployment choices",
    blocks: [
      { type: "context", text: "Review all three choices." },
      ...(card ? [{ type: "buttons" as const, buttons: [{ label: "Help", action: help }] }] : []),
      ...selects,
    ],
  };
  const payload = { text: "Deployment details. ".repeat(1_500), presentation };
  const prepared =
    delivery === "reply"
      ? await prepareLineReplyPayload(payload)
      : await lineOutboundAdapter.renderPresentation!({
          payload,
          presentation: adaptMessagePresentationForChannel({
            presentation,
            capabilities: LINE_PRESENTATION_CAPABILITIES,
          }),
          ctx: {} as never,
        });
  if (!prepared) {
    throw new Error("LINE presentation did not render");
  }
  if (delivery === "reply") {
    createDeps({
      processLineMessage,
      chunkText,
      createFlexMessage,
      pushMessagesLine,
      replyMessageLine,
    });
    await deliverLineAutoReply({
      ...baseDeliveryParams,
      cfg: LINE_TEST_CFG,
      accountId: "default",
      payload: prepared,
      lineData: prepared.channelData?.line as LineChannelData,
    });
  } else {
    await lineOutboundAdapter.sendPayload!({
      to: "line:user:Uselect",
      text: prepared.text ?? "",
      payload: prepared,
      cfg: LINE_TEST_CFG,
    });
  }

  const messages = requests.flatMap((request) => request.body.messages);
  const text = wireText(messages);
  const options = selects.flatMap((select) => select.options);
  const controls = messages.flatMap((message) => message.quickReply?.items ?? []);
  expect(requests.length).toBeGreaterThan(1);
  expect(requests.every((request) => request.body.messages.length <= 5)).toBe(true);
  expect(requests[0]?.path).toBe(`/v2/bot/message/${delivery}`);
  expect(controls).toHaveLength(13);
  expect(controls.map(({ action }) => action.text)).toEqual(
    options.slice(0, 13).map((option) => option.action.command),
  );
  expect(controls.every(({ action }) => Array.from(action.label).length <= 20)).toBe(true);
  expect(messages.filter((message) => message.quickReply)).toEqual([messages.at(-1)]);
  for (const select of selects) {
    expect(text).toContain(select.placeholder);
  }
  for (const option of options.slice(13)) {
    expect(text).toContain(`${option.label}: ${option.action.command}`);
  }
  expect(messages.filter((message) => message.type === "flex")).toHaveLength(card ? 1 : 0);
  expect(text.includes(presentation.title!)).toBe(!card);
});

it("preserves source order of kept Flex card alongside overflow text through the production outbound adapter", async () => {
  const keptTable = "| Small | Card |\n|---|---|\n| Kept | row |";
  const bigRows = Array.from({ length: 13 }, (_, i) => `| Big${i + 1} | $${i + 1}.00 |`).join("\n");
  const overflowTable = `| Name | Price |\n|---|---|\n${bigRows}`;
  const markdown = `Header\n\n${keptTable}\n\nBetween\n\n${overflowTable}\n\nFooter`;

  await sendPayload("UtestMixed", markdown);

  const allMessages = requests.flatMap((request) => request.body.messages);
  const firstFlexIdx = allMessages.findIndex((message) => message.type === "flex");
  expect(firstFlexIdx).toBeGreaterThanOrEqual(0);
  const beforeFlex = allMessages.slice(0, firstFlexIdx);
  const afterFlex = allMessages.slice(firstFlexIdx + 1);

  const beforeText = wireText(beforeFlex);
  const afterText = wireText(afterFlex);

  expect(beforeText).toContain("Header");
  expect(afterText).toContain("Big1");
  expect(afterText).toContain("Big13");
  expect(afterText).toContain("Footer");

  expect(beforeText).not.toContain("Big1");
  expect(afterText).not.toContain("Header");

  const allText = wireText(allMessages);
  for (let i = 1; i <= 13; i++) {
    expect(allText).toContain(`Big${i}`);
  }
});

it("delivers every line of an oversized code block through the production outbound adapter", async () => {
  const code = Array.from({ length: 120 }, (_, i) => `const line${i} = ${i}; // padding pad`).join(
    "\n",
  );
  const markdown = `Header\n\n\`\`\`ts\n${code}\n\`\`\`\n\nFooter`;
  expect(code.length).toBeGreaterThan(2000);

  await sendPayload("UtestCodeOverflow", markdown);

  const allMessages = requests.flatMap((request) => request.body.messages);
  const allText = wireText(allMessages);

  for (const line of [0, 60, 119]) {
    expect(allText).toContain(`const line${line} = ${line};`);
  }
  expect(allText).not.toContain("\n...");
  expect(allText).toContain("Header");
  expect(allText).toContain("Footer");
  expect(allText.indexOf("Header")).toBeLessThan(allText.indexOf("const line0"));
  expect(allText.indexOf("const line119")).toBeLessThan(allText.indexOf("Footer"));
  expect(allMessages.some((message) => message.altText === "Code")).toBe(false);
});

it("pushes a card, caption and image in one request with all three provider IDs", async () => {
  const result = await sendPayload("Ubatch", "Caption", {
    channelData: { line: { flexMessage: { altText: "Card", contents: { type: "bubble" } } } },
    mediaUrl: "https://example.test/image.jpg",
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    path: "/v2/bot/message/push",
    body: {
      to: "Ubatch",
      messages: [
        { type: "flex", altText: "Card" },
        { type: "text", text: "Caption" },
        { type: "image", originalContentUrl: "https://example.test/image.jpg" },
      ],
    },
  });
  expect(result.receipt?.platformMessageIds).toEqual(["loopback-0", "loopback-1", "loopback-2"]);
  expect(result.receipt?.parts).toMatchObject([
    { platformMessageId: "loopback-0", index: 0, kind: "card" },
    { platformMessageId: "loopback-1", index: 1, kind: "text" },
    { platformMessageId: "loopback-2", index: 2, kind: "media" },
  ]);
});

it("keeps rendered-code quick replies on final media on the actual LINE HTTP wire", async () => {
  const markdown = "```js\nfirst()\n```";

  await sendPayload("UtestRichMedia", markdown, {
    mediaUrl: "https://example.com/image.jpg",
    channelData: { line: { quickReplies: ["Continue"] } },
  });

  expect(requests).toHaveLength(1);
  expect(requests[0]?.body.messages).toMatchObject([
    { type: "flex", altText: "Code" },
    {
      type: "image",
      originalContentUrl: "https://example.com/image.jpg",
      quickReply: continueReply,
    },
  ]);
});

it.each(["direct", "auto-reply", "location only"] as const)(
  "does not let location text take the quote on %s",
  async (route) => {
    const to = "line:user:Ulocation";
    const text = route === "location only" ? "" : "Meet me there.";
    const replyToId = "location-source";
    const quoteToken = "location-quote";
    const line = {
      location: { title: " ", address: "1 Main Street", latitude: 35.6895, longitude: 139.6917 },
      ...(route === "auto-reply" ? { quickReplies: ["Continue"] } : {}),
    };
    recordLineQuoteToken({ accountId: "default", chatId: to, messageId: replyToId, quoteToken });
    if (route === "auto-reply") {
      await deliverLineAutoReply({
        ...baseDeliveryParams,
        cfg: LINE_TEST_CFG,
        accountId: "default",
        to,
        claimReplyToken: undefined,
        payload: { text, replyToId },
        lineData: line,
      });
    } else {
      await lineOutboundAdapter.sendPayload!({
        cfg: LINE_TEST_CFG,
        accountId: "default",
        to,
        text,
        replyToId,
        payload: { text, channelData: { line } },
      });
    }
    expect(requests).toHaveLength(1);
    const messages = requests[0]?.body.messages;
    expect(messages?.[0]).toEqual({ type: "text", text: "1 Main Street\n35.6895, 139.6917" });
    expect(messages).toHaveLength(text ? 2 : 1);
    if (text) {
      expect(messages?.[1]).toMatchObject({ type: "text", text, quoteToken });
    }
  },
);

it.each(["push", "reply"] as const)(
  "bounds %s carousel fallback text and preserves its controls",
  async (route) => {
    const cfg = { channels: { line: { textChunkLimit: 5 } } };
    const to = "line:user:Ugenerated";
    const replyToId = "fallback-source";
    const quoteToken = "fallback-quote";
    recordLineQuoteToken({ accountId: "default", chatId: to, messageId: replyToId, quoteToken });
    const carousel: LineChannelData = {
      templateMessage: {
        type: "carousel",
        columns: [{ title: "First", text: "Missing actions", actions: [] }],
      },
    };

    const first = requests.length;
    const line: LineChannelData = {
      ...carousel,
      quickReplies: ["Continue"],
    };
    const payload = {
      text: "",
      replyToId,
      channelData: { line },
    };
    if (route === "push") {
      await lineOutboundAdapter.sendPayload!({
        cfg,
        to,
        accountId: "default",
        text: "",
        payload,
        replyToId,
      });
    } else {
      await deliverLineAutoReply({
        ...baseDeliveryParams,
        cfg,
        to,
        accountId: "default",
        payload,
        lineData: line,
      });
    }
    const batches = requests.slice(first);
    expect(batches[0]?.path).toBe(`/v2/bot/message/${route}`);
    expect(batches.every(({ body }) => body.messages.length <= 5)).toBe(true);
    const sent = batches.flatMap(({ body }) => body.messages);
    expect(sent.map(({ text }) => text).join("")).toBe("First: Missing actions");
    expect(
      sent.every(
        ({ type, text }) =>
          type === "text" && typeof text === "string" && text.length > 0 && text.length <= 5,
      ),
    ).toBe(true);
    expect(sent.filter((message) => "quoteToken" in message)).toEqual([sent[0]]);
    expect(sent[0]).toMatchObject({ quoteToken });
    expect(sent.filter(({ quickReply }) => quickReply)).toEqual([sent.at(-1)]);
    expect(sent.at(-1)?.quickReply?.items[0]?.action.label).toBe("Continue");
  },
);

const fileUrl = "https://example.test/document.pdf";
function attachmentUrl(length: number) {
  const prefix = "https://example.test/";
  return prefix + "a".repeat(length - prefix.length - 4) + ".pdf";
}

it.each(["push", "reply"] as const)(
  "preserves each validated attachment target and its controls on %s",
  async (route) => {
    const to = "line:user:Uattachment";
    const replyToId = "attachment-source";
    const quoteToken = "attachment-quote";
    recordLineQuoteToken({ accountId: "default", chatId: to, messageId: replyToId, quoteToken });
    const line = { quickReplies: ["Continue"] };
    for (const [mediaUrl, limit, kind] of [
      [fileUrl, fileUrl.length + 1, "text"],
      [fileUrl, fileUrl.length, "text"],
      [fileUrl, 5, "button"],
      ["https://example.test/movie.mp4", 5, "button"],
      [attachmentUrl(1000), 5, "button"],
      [attachmentUrl(1001), 5, "text"],
      [attachmentUrl(2000), 5, "text"],
    ] as const) {
      const cfg = { channels: { line: { textChunkLimit: limit } } };
      const payload = { text: "", mediaUrl, replyToId, channelData: { line } };
      const first = requests.length;
      if (route === "reply") {
        await deliverLineAutoReply({
          ...baseDeliveryParams,
          accountId: "default",
          cfg,
          to,
          payload,
          lineData: line,
        });
      } else {
        await lineOutboundAdapter.sendPayload!({
          cfg,
          to,
          accountId: "default",
          text: "",
          replyToId,
          payload,
        });
      }
      const batch = requests.slice(first);
      expect(batch.map(({ path }) => path)).toEqual([`/v2/bot/message/${route}`]);
      expect(batch[0]?.body.messages).toHaveLength(1);
      const message = batch[0]?.body.messages[0];
      if (kind === "text") {
        expect(message).toMatchObject({ type: "text", text: mediaUrl });
      } else {
        expect(message).toMatchObject({
          type: "template",
          template: { type: "buttons", actions: [{ type: "uri", uri: mediaUrl }] },
        });
      }
      expect(message).not.toHaveProperty("quoteToken");
      expect(message?.quickReply?.items.map(({ action }) => action.label)).toEqual(["Continue"]);
    }
  },
);

it("does not upgrade ordinary URL text to an attachment action or exempt it from the cap", async () => {
  await lineOutboundAdapter.sendPayload!({
    cfg: { channels: { line: { textChunkLimit: 5 } } },
    to: "line:user:Utext",
    text: fileUrl,
    payload: { text: fileUrl },
  });
  const messages = requests.flatMap(({ body }) => body.messages);
  expect(messages.length).toBeGreaterThan(1);
  expect(
    messages.every(({ type, text }) => type === "text" && text !== undefined && text.length <= 5),
  ).toBe(true);
  expect(messages.map(({ text }) => text).join("")).toBe(fileUrl);
});

it("recovers an attachment button rejected with a definitive 400 as one complete text link", async () => {
  const line = { quickReplies: ["Continue"] };
  await expect(
    lineOutboundAdapter.sendPayload!({
      cfg: { channels: { line: { textChunkLimit: 5 } } },
      to: "line:user:UattachmentRecovery",
      text: "",
      payload: { text: "", mediaUrl: fileUrl, channelData: { line } },
    }),
  ).rejects.toMatchObject({
    code: "CHANNEL_PARTIAL_DELIVERY",
    deliveryResult: { visibleReplySent: true },
  });
  expect(requests.map(({ body }) => body.messages)).toMatchObject([
    [{ type: "template", template: { actions: [{ type: "uri", uri: fileUrl }] } }],
    [{ type: "text", text: fileUrl, quickReply: { items: [{ action: { label: "Continue" } }] } }],
  ]);
});

it.each(["push", "reply"] as const)(
  "bounds the location fallback without quoting any of its parts on %s",
  async (route) => {
    const cfg = { channels: { line: { textChunkLimit: 5 } } };
    const to = "line:user:Ulocation";
    const text = "Meet";
    const replyToId = "location-source";
    const quoteToken = "location-quote";
    const line = {
      location: { title: " ", address: "1 Main Street", latitude: 35.6895, longitude: 139.6917 },
      quickReplies: ["Continue"],
    };
    recordLineQuoteToken({ accountId: "default", chatId: to, messageId: replyToId, quoteToken });
    if (route === "reply") {
      await deliverLineAutoReply({
        ...baseDeliveryParams,
        accountId: "default",
        cfg,
        to,
        payload: { text, replyToId },
        lineData: line,
      });
    } else {
      await lineOutboundAdapter.sendPayload!({
        cfg,
        to,
        accountId: "default",
        text,
        replyToId,
        payload: { text, channelData: { line } },
      });
    }
    const messages = requests.flatMap(({ body }) => body.messages);
    const parts = messages.slice(0, -1);
    expect(parts.map((part) => part.text).join("")).toBe("1 Main Street\n35.6895, 139.6917");
    for (const part of parts) {
      expect(part).toEqual({ type: "text", text: expect.any(String) });
      expect(part.text?.length).toBeLessThanOrEqual(5);
    }
    expect(requests[0]?.path).toBe(`/v2/bot/message/${route}`);
    expect(messages.at(-1)).toMatchObject({
      type: "text",
      text,
      quoteToken,
      quickReply: continueReply,
    });
  },
);

it.each(["direct", "auto-reply", "standalone"] as const)(
  "keeps the quote on the caption when a WebP becomes a link on %s",
  async (route) => {
    const to = "line:user:Uwebp";
    const text = "Here you go";
    const mediaUrl = "https://example.test/image.webp";
    const replyToId = "webp-source";
    const quoteToken = "webp-quote";
    const line = { quickReplies: ["Continue"] };
    const context = { cfg: LINE_TEST_CFG, accountId: "default", to, text, replyToId };
    recordLineQuoteToken({ accountId: "default", chatId: to, messageId: replyToId, quoteToken });
    if (route === "direct") {
      await lineOutboundAdapter.sendPayload!({
        ...context,
        payload: { text, mediaUrl, channelData: { line } },
      });
    } else if (route === "auto-reply") {
      await deliverLineAutoReply({
        ...baseDeliveryParams,
        ...context,
        claimReplyToken: undefined,
        payload: { text, mediaUrl, replyToId },
        lineData: line,
      });
    } else {
      await lineOutboundAdapter.sendMedia!({ ...context, mediaUrl });
    }
    expect(requests).toHaveLength(1);
    const messages = requests[0]?.body.messages;
    expect(messages).toMatchObject([
      { type: "text", text: mediaUrl },
      {
        type: "text",
        text,
        quoteToken,
        ...(route === "standalone" ? {} : { quickReply: continueReply }),
      },
    ]);
    expect(messages?.[0]).not.toHaveProperty("quoteToken");
  },
);

it("keeps the JPEG and caption when LINE refuses only the quote token", async () => {
  const to = "line:user:UtestQuoteOnly";
  const mediaUrl = "https://example.test/valid.jpg";
  const text = "Here you go";
  const quoteToken = "rejected-quote";
  const replyToId = "quoted-source";
  recordLineQuoteToken({ accountId: "default", chatId: to, messageId: replyToId, quoteToken });
  const result = await lineOutboundAdapter.sendMedia!({
    cfg: LINE_TEST_CFG,
    accountId: "default",
    to,
    text,
    mediaUrl,
    replyToId,
  });
  const image = { type: "image", originalContentUrl: mediaUrl, previewImageUrl: mediaUrl };
  const caption = { type: "text", text };
  expect(requests.map((request) => request.body.messages)).toEqual([
    [image, { ...caption, quoteToken }],
    [image, caption],
  ]);
  expect(result.receipt?.parts).toMatchObject([
    { platformMessageId: "loopback-0", kind: "media" },
    { platformMessageId: "loopback-1", kind: "text" },
  ]);
  expect(recordChannelActivityMock).toHaveBeenCalledOnce();
});

it("recovers a rejected card with the bounded postback label sent to LINE", async () => {
  const label = "x".repeat(5001);
  const button = { type: "postback", label: "x".repeat(20), data: "pick" };
  await expect(
    sendPayload("UtestAutoReplyRecovery", "", {
      channelData: {
        line: {
          flexMessage: { altText: "Card", contents: { type: "bubble" } },
          quickReplyItems: [{ label, action: { type: "callback", value: "pick" } }],
        },
      },
    }),
  ).rejects.toMatchObject({
    code: "CHANNEL_PARTIAL_DELIVERY",
    deliveryResult: { messageIds: ["loopback-0"], visibleReplySent: true },
  });
  const quickReply = { items: [{ action: button }] };
  expect(requests.map((request) => request.body.messages)).toMatchObject([
    [{ type: "flex", quickReply }],
    [{ type: "text", text: "Options:\n- " + button.label, quickReply }],
  ]);
});

it("does not push a placeholder when the rejected card had no usable buttons", async () => {
  await expect(
    sendPayload("UtestAutoReplyRecovery", "", {
      channelData: {
        line: {
          flexMessage: { altText: "Card", contents: { type: "bubble" } },
          quickReplies: [" "],
        },
      },
    }),
  ).rejects.toMatchObject({ name: "PlatformMessageNotDispatchedError", retryable: false });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body.messages).toMatchObject([{ type: "flex" }]);
  expect(requests[0]?.body.messages[0]).not.toHaveProperty("quickReply");
});

it.each(["direct push", "auto-reply"] as const)(
  "recovers quick replies from a rejected final Markdown card on %s",
  async (route) => {
    const to = "line:user:UtestAutoReplyRecovery";
    const text = "Choose one\n\n```js\nfirst()\n```";
    const line = { quickReplies: ["Continue"] };
    const quoted = route === "direct push";
    if (quoted) {
      recordLineQuoteToken({
        accountId: "default",
        chatId: to,
        messageId: "source",
        quoteToken: "old-quote",
      });
      await expect(
        lineOutboundAdapter.sendPayload!({
          to,
          text,
          cfg: LINE_TEST_CFG,
          accountId: "default",
          replyToId: "source",
          payload: { text, channelData: { line } },
        }),
      ).rejects.toMatchObject({
        code: "CHANNEL_PARTIAL_DELIVERY",
        deliveryResult: { messageIds: ["loopback-0"], visibleReplySent: true },
      });
    } else {
      createDeps({ processLineMessage, chunkText, pushMessagesLine });
      await expect(
        deliverLineAutoReply({
          ...baseDeliveryParams,
          cfg: LINE_TEST_CFG,
          accountId: "default",
          to,
          claimReplyToken: undefined,
          payload: { text },
          lineData: line,
        }),
      ).resolves.toMatchObject({ status: "partial", visibleReplySent: true });
    }
    const caption = { type: "text", text: "Choose one" };
    const quickReply = {
      items: [{ type: "action", action: { type: "message", label: "Continue", text: "Continue" } }],
    };
    const card = expect.objectContaining({ type: "flex", altText: "Code", quickReply });
    expect(requests.map((request) => request.body.messages)).toEqual([
      [quoted ? { ...caption, quoteToken: "old-quote" } : caption, card],
      [{ ...caption, quickReply }],
    ]);
    expect(recordChannelActivityMock).toHaveBeenCalledOnce();
  },
);

it.each(["direct push", "reply then push"] as const)(
  "keeps the untouched tail quote after five rejected cards on %s",
  async (route) => {
    const to = "line:user:UtestAutoReplyRecovery";
    const replyToId = "card-overflow-source";
    const quoteToken = "tail-quote";
    const tail = "After the cards";
    const text = [...Array(5).fill("```js\ncard()\n```"), tail].join("\n\n");
    recordLineQuoteToken({ accountId: "default", chatId: to, messageId: replyToId, quoteToken });
    if (route === "direct push") {
      await expect(
        lineOutboundAdapter.sendPayload!({
          cfg: LINE_TEST_CFG,
          accountId: "default",
          to,
          text,
          replyToId,
          payload: { text },
        }),
      ).rejects.toMatchObject({
        code: "CHANNEL_PARTIAL_DELIVERY",
        deliveryResult: { messageIds: ["loopback-0"], visibleReplySent: true },
      });
    } else {
      await expect(
        deliverLineAutoReply({
          ...baseDeliveryParams,
          cfg: LINE_TEST_CFG,
          accountId: "default",
          to,
          claimReplyToken: () => "rejected-rich-reply",
          payload: { text, replyToId },
          lineData: {},
        }),
      ).resolves.toMatchObject({ status: "partial", visibleReplySent: true });
    }
    expect(requests.map(({ path }) => path)).toEqual([
      ...(route === "direct push" ? [] : ["/v2/bot/message/reply"]),
      "/v2/bot/message/push",
      "/v2/bot/message/push",
    ]);
    for (const request of requests.slice(0, -1)) {
      expect(request.body.messages.map((message) => message.type)).toEqual(Array(5).fill("flex"));
      expect(request.body.messages.some((message) => "quoteToken" in message)).toBe(false);
    }
    expect(requests.at(-1)?.body.messages).toEqual([{ type: "text", text: tail, quoteToken }]);
    expect(recordChannelActivityMock).toHaveBeenCalledOnce();
  },
);

it("does not synthesize delimiters in rendered text sent with a LINE reply token", async () => {
  const body = "x".repeat(5100);
  const escaped = "\\~".repeat(3);
  await deliverLineAutoReply({
    ...baseDeliveryParams,
    cfg: LINE_TEST_CFG,
    payload: { text: [escaped, body, escaped].join("\n") },
    lineData: {},
  });
  expect(requests.map(({ path }) => path)).toEqual(["/v2/bot/message/reply"]);
  const messages = requests.flatMap(({ body: batch }) => batch.messages);
  expect(messages.length).toBeGreaterThan(1);
  expect(
    messages.every(
      ({ type, text }) => type === "text" && text !== undefined && text.length <= 5000,
    ),
  ).toBe(true);
  const lines = messages.flatMap(({ text }) => text!.split("\n"));
  expect([lines[0], lines.at(-1)]).toEqual(["~~~", "~~~"]);
  expect(lines.slice(1, -1).join("")).toBe(body);
});
