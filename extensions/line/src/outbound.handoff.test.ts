import { json } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import {
  loadBundledEntryExportSync,
  type BundledEntryModuleLoadOptions,
} from "openclaw/plugin-sdk/channel-entry-contract";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { chunkMarkdownText } from "openclaw/plugin-sdk/reply-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, aroundEach, beforeEach, expect, it, vi } from "vitest";
import { waitForEffectPreparation } from "../../test-support/effect-preparation.test-support.js";
import type { ChannelPlugin, OpenClawConfig, PluginRuntime, ReplyPayload } from "../api.js";
import { linePlugin } from "../channel-plugin-api.js";
import lineEntry from "../index.js";
import { recordLineQuoteToken } from "./quote-tokens.js";
import { getLineRuntime, setLineRuntime } from "./runtime.js";

const mediaPreparation = vi.hoisted(() => vi.fn<() => void | Promise<void>>());

const effectGate = await vi.hoisted(async () =>
  (
    await import("../../test-support/effect-preparation.test-support.js")
  ).createEffectPreparationGate(),
);
// mock-isolation: Share the export-preserving factory, but keep the preparation gate suite-local.
vi.mock("openclaw/plugin-sdk/fetch-runtime", effectGate.mockRuntime);

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    async resolvePinnedHostnameWithPolicy(
      ...args: Parameters<typeof actual.resolvePinnedHostnameWithPolicy>
    ) {
      await mediaPreparation();
      return await actual.resolvePinnedHostnameWithPolicy(...args);
    },
  };
});

const entryLoadOptions: BundledEntryModuleLoadOptions = {
  createLoaderForTest: (() => (specifier: string) => {
    if (/[\\/]channel-plugin-api\.[jt]s$/u.test(specifier)) {
      return { linePlugin };
    }
    if (/[\\/]runtime-api\.[jt]s$/u.test(specifier)) {
      return { setLineRuntime };
    }
    throw new Error(`Unexpected LINE entry module: ${specifier}`);
  }) as never,
};

const cfg: OpenClawConfig = {
  channels: { line: { channelAccessToken: "test-token", channelSecret: "test-secret" } },
};
const to = "U0123456789abcdef0123456789abcdef";
const mediaUrl = "https://93.184.216.34/picture.png";
const mediaRoutes = ["message-media", "outbound-media"] as const;
type Route = "message-text" | (typeof mediaRoutes)[number];
type HandoffChannel = Pick<ChannelPlugin, "id" | "message" | "outbound">;
type WireRequest = {
  to: string;
  messages: Array<{ type: string; text?: string; quoteToken?: string }>;
};

let plugin: HandoffChannel;
let controller: AbortController;
let requests: WireRequest[];
let onRequest: ((request: WireRequest) => number) | undefined;
let onPrepared: (() => void) | undefined;
let startedWhileActive: boolean[];
let origin: string;

const assertDirectAdapterHandoff = () => controller.signal.throwIfAborted();
const retire = () => controller.abort(new Error("LINE handoff retired"));

aroundEach(async (runTest) => {
  await withServer(
    (request, response) => {
      void (async () => {
        const body = (await json(request)) as WireRequest;
        requests.push(body);
        const status = onRequest?.(body) ?? 200;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            status === 200
              ? { sentMessages: body.messages.map((_, index) => ({ id: `sent-${index + 1}` })) }
              : { message: "LINE rejected the request" },
          ),
        );
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
    },
    async (baseUrl) => {
      origin = baseUrl;
      await runTest();
    },
  );
});

beforeEach(() => {
  controller = new AbortController();
  requests = [];
  startedWhileActive = [];
  onRequest = undefined;
  onPrepared = undefined;
  mediaPreparation.mockReset();
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== "https://api.line.me") {
        throw new Error(`Unexpected LINE test request origin: ${url.origin}`);
      }
      startedWhileActive.push(!controller.signal.aborted);
      return nativeFetch(new URL(url.pathname, origin), init);
    }),
  );
  const runtime = {
    channel: {
      text: {
        chunkMarkdownText(text: string, limit: number) {
          const chunks = chunkMarkdownText(text, limit);
          onPrepared?.();
          return chunks;
        },
        resolveTextChunkLimit: () => 5000,
      },
    },
  } as unknown as PluginRuntime;
  const registered: HandoffChannel[] = [];
  lineEntry.loadChannelPlugin(entryLoadOptions);
  loadBundledEntryExportSync(
    new URL("../index.js", import.meta.url).href,
    { specifier: "./runtime-api.js", exportName: "setLineRuntime" },
    entryLoadOptions,
  );
  lineEntry.register(
    createTestPluginApi({
      id: "line",
      config: cfg,
      runtime,
      registerChannel(registration) {
        registered.push("plugin" in registration ? registration.plugin : registration);
      },
    }),
  );
  plugin = expectDefined(
    registered.find((entry) => entry.id === "line"),
    "registered LINE",
  );
  expect(plugin).toBe(linePlugin);
  expect(getLineRuntime()).toBe(runtime);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
  vi.resetModules();
});

function send(route: Route, payload: ReplyPayload = { text: "hello" }) {
  const context = {
    cfg,
    to,
    text: payload.text ?? "",
    replyToId: payload.replyToId,
    assertDirectAdapterHandoff,
  };
  if (route === "message-text") {
    return expectDefined(plugin.message?.send?.text, "message text send")(context);
  }
  const sendMedia =
    route === "message-media" ? plugin.message?.send?.media : plugin.outbound?.sendMedia;
  return expectDefined(sendMedia, route)({ ...context, mediaUrl });
}

it.each([...mediaRoutes, "message-text"] as const)(
  "keeps the %s receipt, including text retirement after dispatch",
  async (route) => {
    if (route === "message-text") {
      onRequest = () => {
        retire();
        return 200;
      };
    }
    const result = await send(route);
    expect(result).toMatchObject({
      messageId: "sent-1",
      receipt: { primaryPlatformMessageId: "sent-1" },
    });
    expect(result).not.toHaveProperty("receipt.threadId");
    expect(result).not.toHaveProperty("receipt.parts.0.threadId");
    expect(requests.length).toBeGreaterThan(0);
    expect(startedWhileActive.every(Boolean)).toBe(true);
    expect(requests.every((request) => request.to === to)).toBe(true);
    if (route === "message-text") {
      expect(requests).toHaveLength(1);
    }
  },
);

it.each([false, true])(
  "rechecks the registered caller after effect preparation (retired=%s)",
  async (retired) => {
    const preparing = createDeferred<void>();
    const prepared = createDeferred<void>();
    const dispatched = createDeferred<void>();
    effectGate.prepare = async () => {
      preparing.resolve();
      await prepared.promise;
    };
    onRequest = () => {
      dispatched.resolve();
      retire();
      return 200;
    };
    const sending = send("message-text").then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await waitForEffectPreparation(preparing.promise, dispatched.promise, sending);
      expect(startedWhileActive).toEqual([]);
      if (retired) {
        retire();
      }
      prepared.resolve();
      expect(await sending).toMatchObject(
        retired
          ? { error: { message: "LINE handoff retired" } }
          : { value: { messageId: "sent-1" } },
      );
      expect(requests).toHaveLength(retired ? 0 : 1);
    } finally {
      prepared.resolve();
      await sending;
      effectGate.prepare = undefined;
    }
  },
);

it("checks authority after real text preparation", async () => {
  onPrepared = retire;
  await expect(send("message-text")).rejects.toThrow("LINE handoff retired");
  expect(requests).toEqual([]);
});

it.each(mediaRoutes)(
  "stops %s when the caller retires during address preparation",
  async (route) => {
    const started = createDeferred<void>();
    const resume = createDeferred<void>();
    mediaPreparation.mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
    });
    const sending = send(route, { text: "" });
    const rejected = expect(sending).rejects.toThrow("LINE handoff retired");
    try {
      await started.promise;
      retire();
    } finally {
      resume.resolve();
    }
    await rejected;
    expect(requests).toEqual([]);
    expect(startedWhileActive).toEqual([]);
  },
);

it.each([400, 503])(
  "rechecks the registered caller before retrying a %s response",
  async (status) => {
    if (status === 400) {
      recordLineQuoteToken({
        accountId: "default",
        chatId: to,
        messageId: "source-message",
        quoteToken: "line-test-quote",
      });
    }
    onRequest = () => {
      retire();
      return status;
    };
    await expect(
      send("message-text", {
        text: "answer",
        replyToId: status === 400 ? "source-message" : undefined,
      }),
    ).rejects.toThrow("LINE handoff retired");
    expect(requests).toHaveLength(1);
    if (status === 400) {
      expect(requests[0]?.messages[0]?.quoteToken).toBe("line-test-quote");
    }
    expect(startedWhileActive).toEqual([true]);
  },
);

it.each([false, true])(
  "checks authority before recovering only the standalone caption (retired=%s)",
  async (retired) => {
    recordLineQuoteToken({
      accountId: "default",
      chatId: to,
      messageId: "image-source",
      quoteToken: "image-quote",
    });
    onRequest = () => {
      if (requests.length === 1) {
        if (retired) {
          retire();
        }
        return 400;
      }
      return 200;
    };
    const sending = send("outbound-media", { text: "Caption", replyToId: "image-source" });
    if (retired) {
      await expect(sending).rejects.toThrow("LINE handoff retired");
    } else {
      await expect(sending).rejects.toMatchObject({
        code: "CHANNEL_PARTIAL_DELIVERY",
        deliveryResult: { messageIds: ["sent-1"], receipt: { platformMessageIds: ["sent-1"] } },
      });
    }
    const caption = { type: "text", text: "Caption" };
    expect(requests.map((request) => request.messages)).toEqual([
      [
        { type: "image", originalContentUrl: mediaUrl, previewImageUrl: mediaUrl },
        { ...caption, quoteToken: "image-quote" },
      ],
      ...(retired ? [] : [[caption]]),
    ]);
    expect(startedWhileActive).toEqual(retired ? [true] : [true, true]);
  },
);

it("does not retry unquoted or recover text when an ambiguous mixed push later returns 400", async () => {
  recordLineQuoteToken({
    accountId: "default",
    chatId: to,
    messageId: "mixed-source",
    quoteToken: "mixed-quote",
  });
  onRequest = () => (requests.length === 1 ? 503 : 400);
  const sendPayload = expectDefined(plugin.outbound?.sendPayload, "payload send");
  await expect(
    sendPayload({
      cfg,
      to,
      text: "Caption",
      replyToId: "mixed-source",
      payload: {
        text: "Caption",
        channelData: { line: { flexMessage: { altText: "Card", contents: { type: "bubble" } } } },
      },
      assertDirectAdapterHandoff,
    }),
  ).rejects.toMatchObject({ status: 400 });
  const batch = [
    expect.objectContaining({ type: "flex" }),
    { type: "text", text: "Caption", quoteToken: "mixed-quote" },
  ];
  expect(requests.map((request) => request.messages)).toEqual([batch, batch]);
});

it("stops later payload batches and retains the accepted batch observation", async () => {
  const accepted: string[] = [];
  const sendPayload = expectDefined(plugin.outbound?.sendPayload, "payload send");
  await expect(
    sendPayload({
      cfg,
      to,
      text: "",
      payload: {
        channelData: { line: { quickReplies: ["OK"] } },
        mediaUrls: Array.from({ length: 6 }, () => mediaUrl),
      },
      assertDirectAdapterHandoff,
      onDeliveryResult: (result) => {
        accepted.push(result.messageId);
        retire();
      },
    }),
  ).rejects.toThrow("LINE handoff retired");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.messages).toHaveLength(5);
  expect(accepted).toEqual(["sent-1"]);
});
