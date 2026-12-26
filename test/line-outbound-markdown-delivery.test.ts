import { json } from "node:stream/consumers";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { withServer, withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { linePlugin } from "../extensions/line/api.js";
import { setLineRuntime } from "../extensions/line/runtime-api.js";
import { chunkText } from "../src/auto-reply/chunk.js";
import { deliverOutboundPayloadsCore } from "../src/infra/outbound/deliver-core.js";
import { prepareOutboundPayloadBatch } from "../src/infra/outbound/deliver-prepare.js";
import { createEmptyPluginRegistry } from "../src/plugins/registry-empty.js";
import { setActivePluginRegistry } from "../src/plugins/runtime.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";

afterEach(() => {
  vi.unstubAllGlobals();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

function registerLineForDelivery() {
  const runtime = createPluginRuntimeMock();
  runtime.channel.text.chunkText = chunkText;
  setLineRuntime(runtime);
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "line", source: "test", plugin: linePlugin }]),
  );
}

async function deliverToLoopback(
  text: string,
  chunkMode: "length" | "newline" = "length",
  textChunkLimit?: number,
  formatting?: { textLimit?: number; chunkMode?: "length" | "newline" },
) {
  const cfg = {
    channels: {
      line: {
        channelAccessToken: "synthetic-loopback-token",
        textChunkLimit,
        streaming: { chunkMode },
      },
    },
  };
  const target = "U01234567890123456789012345678901";
  registerLineForDelivery();
  type PushBody = { messages: { type: string; text?: string; contents?: unknown }[] };
  const batches: PushBody[] = [];
  const paths: string[] = [];
  await withServer(
    (req, res) => {
      void json(req).then((body) => {
        const batch = body as PushBody;
        paths.push(`${req.method} ${req.url}`);
        batches.push(batch);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            sentMessages: batch.messages.map((_, i) => ({ id: String(i + 1) })),
          }),
        );
      });
    },
    async (origin) => {
      const originalFetch = globalThis.fetch;
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          expect(url.href).toBe("https://api.line.me/v2/bot/message/push");
          return originalFetch(new URL(url.pathname, origin), init);
        }),
      );
      const params = { cfg, channel: "line" as const, to: target, payloads: [{ text }] };
      const results = formatting
        ? await withStateDirEnv("openclaw-line-formatting-", async () => {
            const result = await sendDurableMessageBatch({
              ...params,
              formatting,
              durability: "required",
            });
            if (result.status === "failed" || result.status === "partial_failed") {
              throw result.error;
            }
            expect(result.status).toBe("sent");
            return result.results;
          })
        : await deliverOutboundPayloadsCore({
            ...params,
            preparedBatch: await prepareOutboundPayloadBatch(params),
          });
      expect(paths).toEqual(["POST /v2/bot/message/push"]);
      expect(results.map((result) => result.receipt?.platformMessageIds)).toEqual(
        batches.map(({ messages }) => messages.map((_, index) => String(index + 1))),
      );
    },
  );
  return batches.map(({ messages }) => messages);
}

it.each(["length", "newline"] as const)(
  "delivers both sides of a divider in %s mode at a five-character LINE limit",
  async (mode) => {
    expect(await deliverToLoopback("Hello\n\n---\n\nWorld", mode, 5)).toEqual([
      [
        { type: "text", text: "Hello" },
        { type: "text", text: "World" },
      ],
    ]);
  },
);

it("delivers an intact Flex table with inline-code spacing at a five-character LINE limit", async () => {
  const batches = await deliverToLoopback(
    "| Name | Command |\n| --- | --- |\n| Run | `a  b` |",
    "length",
    5,
  );
  expect(batches).toMatchObject([[{ type: "flex" }]]);
  expect(JSON.stringify(batches[0]?.[0]?.contents)).toContain("a  b");
});

it("normalizes prose separators without rewriting inline-code separators in paragraph mode", async () => {
  const batches = await deliverToLoopback(
    "Prose\u2028line then `a\u2028b` and `c\u2029d`.",
    "newline",
  );
  expect(batches).toEqual([[{ type: "text", text: "Prose\nline then a\u2028b and c\u2029d." }]]);
});

it.each(["\u2028", "\u2029"])(
  "keeps literal separator %j at a two-character chunk boundary",
  async (separator) => {
    const text = `a${separator}b`;
    const batches = await deliverToLoopback("`" + text + "`", "newline", 2);
    expect(batches).toEqual([
      [
        { type: "text", text: text.slice(0, 2) },
        { type: "text", text: "b" },
      ],
    ]);
  },
);

it("keeps the following paragraph separate after wrapping an oversized paragraph", async () => {
  const long = "x".repeat(5001);
  const batches = await deliverToLoopback(long + "\n\nEnd", "newline");
  expect(batches).toEqual([
    [
      { type: "text", text: "x".repeat(5000) },
      { type: "text", text: "x" },
      { type: "text", text: "End" },
    ],
  ]);
});

it("preserves ordinary inline-code spaces at a three-character cut", async () => {
  const batches = await deliverToLoopback("`a  b`", "newline", 3);
  expect(batches).toEqual([
    [
      { type: "text", text: "a  " },
      { type: "text", text: "b" },
    ],
  ]);
});

it("keeps a code-led paragraph separate after wrapping oversized prose", async () => {
  expect(await deliverToLoopback("x".repeat(5001) + "\n\n`a  b`", "newline")).toEqual([
    [
      { type: "text", text: "x".repeat(5000) },
      { type: "text", text: "x" },
      { type: "text", text: "a  b" },
    ],
  ]);
});

it.each([
  ["length", "😀", ["😀"]],
  ["newline", "😀", ["😀"]],
  ["length", "a😀😀b", ["a", "😀", "😀", "b"]],
  ["newline", "a😀😀b", ["a", "😀", "😀", "b"]],
] as const)(
  "keeps %s-mode text %s intact at the two-unit minimum",
  async (mode, source, expected) => {
    const batches = await deliverToLoopback(source, mode, 2);
    expect(batches).toEqual([expected.map((text) => ({ type: "text", text }))]);
    expect(
      batches
        .flat()
        .map(({ text }) => text)
        .join(""),
    ).toBe(source);
  },
);

it("preserves blank lines and indentation when fenced code exceeds the LINE Flex limit", async () => {
  const code = "a".repeat(1000) + "\n\n    " + "b".repeat(3000) + "\n" + "c".repeat(2500);
  const batches = await deliverToLoopback(["```", code, "```"].join("\n"), "newline");
  const messages = batches.flat();
  expect(messages.length).toBeGreaterThan(1);
  for (const message of messages) {
    expect(message.type).toBe("text");
    expect(message.text!.length).toBeLessThanOrEqual(5000);
  }
  expect(messages.map(({ text }) => text).join("")).toBe(code);
});

it.each(["~", "`"])("does not add %s fence markers when chunking rendered text", async (marker) => {
  const escaped = ("\\" + marker).repeat(3);
  const body = "x".repeat(5100);
  const batches = await deliverToLoopback([escaped, body, escaped].join("\n"));
  const messages = batches.flat();
  expect(messages.length).toBeGreaterThan(1);
  expect(
    messages.every(
      ({ type, text }) => type === "text" && text !== undefined && text.length <= 5000,
    ),
  ).toBe(true);
  const lines = messages.flatMap(({ text }) => text!.split("\n"));
  expect([lines[0], lines.at(-1)]).toEqual([marker.repeat(3), marker.repeat(3)]);
  expect(lines.slice(1, -1).join("")).toBe(body);
});

it.each([
  {
    source: "x".repeat(11),
    configured: undefined,
    mode: "length",
    formatting: { textLimit: 7 },
    expected: ["xxxxxxx", "xxxx"],
  },
  {
    source: "abcdefghijk",
    configured: 5,
    mode: "length",
    formatting: { textLimit: 7 },
    expected: ["abcde", "fghij", "k"],
  },
  {
    source: "abcdefgh\n\nZ",
    configured: 20,
    mode: "length",
    formatting: { textLimit: 7, chunkMode: "newline" },
    expected: ["abcdefg", "h", "Z"],
  },
  {
    source: "a\u2028b",
    configured: 20,
    mode: "newline",
    formatting: { chunkMode: "length" },
    expected: ["a\u2028b"],
  },
] as const)(
  "applies durable formatting $formatting within configured limit $configured to $source",
  async ({ source, configured, mode, formatting, expected }) => {
    const batches = await deliverToLoopback(source, mode, configured, formatting);
    expect(batches).toEqual([expected.map((text) => ({ type: "text", text }))]);
  },
);

it.each([
  {
    route: "direct, omitted account",
    skipQueue: true,
    accountId: undefined,
    expected: ["xxxxxxx", "xxxx"],
  },
  {
    route: "direct, explicit work",
    skipQueue: true,
    accountId: "work",
    expected: ["xxxxxxx", "xxxx"],
  },
  {
    route: "direct, explicit inherited limit",
    skipQueue: true,
    accountId: "other",
    expected: ["xxxxxxxxxx", "x"],
  },
  {
    route: "queued, omitted account",
    skipQueue: false,
    accountId: undefined,
    expected: ["xxxxxxx", "xxxx"],
  },
])("uses the sending account's limit for $route", async ({ skipQueue, accountId, expected }) => {
  registerLineForDelivery();
  const cfg = {
    channels: {
      line: {
        defaultAccount: "work",
        textChunkLimit: 10,
        accounts: {
          work: { channelAccessToken: "synthetic-work", textChunkLimit: 7 },
          other: { channelAccessToken: "synthetic-other" },
        },
      },
    },
  };
  const pushed: string[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect([request.method, request.url]).toEqual([
        "POST",
        "https://api.line.me/v2/bot/message/push",
      ]);
      expect(
        request.headers.get("authorization") === "Bearer synthetic-" + (accountId ?? "work"),
      ).toBe(true);
      const { messages } = (await request.json()) as { messages: { type: string; text: string }[] };
      expect(messages.every(({ type }) => type === "text")).toBe(true);
      pushed.push(messages.map(({ text }) => text));
      return Response.json({
        sentMessages: messages.map((_, index) => ({ id: String(index + 1) })),
      });
    }),
  );
  await withStateDirEnv("openclaw-line-default-limit-", async () => {
    const result = await sendDurableMessageBatch({
      cfg,
      channel: "line",
      to: "U01234567890123456789012345678901",
      payloads: [{ text: "xxxxxxxxxxx" }],
      skipQueue,
      ...(accountId === undefined ? {} : { accountId }),
    });
    if (result.status === "failed" || result.status === "partial_failed") {
      throw result.error;
    }
    expect(result.status).toBe("sent");
  });
  expect(pushed).toEqual([expected]);
});
