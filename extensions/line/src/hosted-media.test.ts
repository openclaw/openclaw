import fs from "node:fs/promises";
import path from "node:path";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type {
  OpenAsyncKeyedStoreOptions,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateSyncKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { chunkMarkdownText } from "openclaw/plugin-sdk/reply-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import {
  mockPinnedHostnameResolution,
  useAutoCleanupTempDirTracker,
  withServer,
} from "openclaw/plugin-sdk/test-env";
import { encodePngRgba } from "openclaw/plugin-sdk/test-media-generation";
import { Value } from "typebox/value";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { deliverLineAutoReply } from "./auto-reply-delivery.js";
import { handleHostedLineMediaRequest } from "./hosted-media.js";
import { lineOutboundAdapter } from "./outbound.js";
import { lineMessageActions } from "./rich-messages.js";
import { setLineRuntime } from "./runtime.js";

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/channel-activity-runtime")>()),
  recordChannelActivity: vi.fn(),
}));

const dirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterAll(async () => {
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    cleanup();
    vi.doUnmock("openclaw/plugin-sdk/channel-activity-runtime");
    vi.resetModules();
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { name: "bare origin", publicOrigin: "https://example.com", oversized: false },
  { name: "trailing-slash origin", publicOrigin: "https://example.com/", oversized: false },
  { name: "oversized preview", publicOrigin: "https://example.com", oversized: true },
])("delivers authorized local images on push and reply with $name", async (fixture) => {
  const { publicOrigin, oversized } = fixture;
  const root = dirs.make("line-hosted-media-");
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace);
  const image = path.join(workspace, "image.png");
  let bytes: Buffer = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV8sAAAAASUVORK5CYII=",
    "base64",
  );
  if (oversized) {
    const pixels = Buffer.alloc(600 * 600 * 4);
    let seed = 84010;
    for (let i = 0; i < pixels.length; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      pixels[i] = i % 4 === 3 ? 255 : seed & 255;
    }
    bytes = encodePngRgba(pixels, 600, 600);
    expect(bytes.length).toBeGreaterThan(1_000_000);
  }
  await fs.writeFile(image, bytes);
  const cfg = {
    gateway: { publicOrigin },
    channels: {
      line: { channelAccessToken: "line-proof-token", channelSecret: "line-proof-secret" },
    },
  };
  setLineRuntime(
    createPluginRuntimeMock({
      state: {
        openKeyedStore: <T>(options: OpenAsyncKeyedStoreOptions): PluginStateKeyedStore<T> => {
          if (options.retention === "retained") {
            throw new Error("The media fixture requires bounded storage");
          }
          const store = createPluginStateSyncKeyedStoreForTests<T>("line", {
            ...options,
            env: { ...process.env, OPENCLAW_STATE_DIR: root },
          });
          return {
            register: async (...args) => store.register(...args),
            registerIfAbsent: async (...args) => store.registerIfAbsent(...args),
            lookup: async (...args) => store.lookup(...args),
            consume: async (...args) => store.consume(...args),
            delete: async (key) => store.delete(key),
            entries: async () => store.entries(),
            clear: async () => store.clear(),
          };
        },
      },
      channel: { text: { chunkMarkdownText, resolveTextChunkLimit: () => 5000 } },
    }),
  );
  mockPinnedHostnameResolution();
  const requests: Array<{
    operation: string;
    messages: Array<{ type: string; originalContentUrl: string; previewImageUrl: string }>;
  }> = [];
  const nativeFetch = globalThis.fetch;
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "api.line.me") {
      return await nativeFetch(input, init);
    }
    if (typeof init?.body !== "string") {
      throw new Error("LINE request body must be JSON");
    }
    requests.push({ operation: url.pathname, ...JSON.parse(init.body) });
    return new Response(JSON.stringify({ sentMessages: [{ id: `fixture-${requests.length}` }] }), {
      headers: { "content-type": "application/json" },
    });
  };
  vi.stubGlobal("fetch", Object.assign(providerFetch, { mock: {} }));
  const mediaAccess = { localRoots: [workspace], readFile: (file: string) => fs.readFile(file) };
  await lineOutboundAdapter.sendMedia!({
    cfg,
    to: "Ufixture",
    text: "",
    mediaUrl: image,
    mediaAccess,
  });
  await deliverLineAutoReply({
    cfg,
    to: "Ufixture",
    payload: { mediaUrl: image },
    lineData: {},
    replyToken: "fixture-reply",
    replyTokenUsed: false,
    textLimit: 5000,
    mediaAccess,
  });
  expect(requests.map(({ operation }) => operation)).toEqual([
    "/v2/bot/message/push",
    "/v2/bot/message/reply",
  ]);
  await withServer(
    (req, res) => {
      void handleHostedLineMediaRequest(req, res);
    },
    async (origin) => {
      const fetchHostedMedia = (url: URL | string, method = "GET") =>
        nativeFetch(url, { method, headers: { Connection: "close" } });
      for (const { messages } of requests) {
        expect(messages).toHaveLength(1);
        const message = messages[0]!;
        expect(message.type).toBe("image");
        if (!oversized) {
          expect(message.previewImageUrl).toBe(message.originalContentUrl);
        }
        const preview = new URL(message.previewImageUrl);
        const previewResponse = await fetchHostedMedia(origin + preview.pathname + preview.search);
        expect(previewResponse.status).toBe(200);
        expect(previewResponse.headers.get("content-type")).toMatch(/^image\/(jpeg|png)$/);
        const previewBytes = Buffer.from(await previewResponse.arrayBuffer());
        expect(previewBytes.length).toBeGreaterThan(0);
        expect(previewBytes.length).toBeLessThanOrEqual(1_000_000);
        const hosted = new URL(message.originalContentUrl);
        expect(hosted.origin).toBe("https://example.com");
        const url = new URL(origin + hosted.pathname + hosted.search);
        expect((await fetchHostedMedia(url, "HEAD")).status).toBe(200);
        for (let read = 0; read < 2; read++) {
          const response = await fetchHostedMedia(url);
          expect(response.status).toBe(200);
          expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
        }
        const denied = new URL(url);
        denied.search = "?token=wrong";
        expect((await fetchHostedMedia(denied)).status).toBe(404);
      }
      const discovery = lineMessageActions.describeMessageTool({ cfg });
      const contribution = Array.isArray(discovery?.schema)
        ? discovery.schema[0]
        : discovery?.schema;
      const schema = contribution?.properties.channelData;
      if (!schema) {
        throw new Error("expected LINE channelData schema");
      }
      const channelData = { line: { previewImageUrl: image } };
      expect(Value.Check(schema, channelData)).toBe(true);
      await lineOutboundAdapter.sendPayload!({
        cfg,
        to: "Ufixture",
        text: "",
        payload: { mediaUrl: "https://example.com/video.mp4", channelData },
        mediaAccess,
      });
      const video = requests.at(-1)!.messages[0]!;
      expect(video).toMatchObject({
        type: "video",
        originalContentUrl: "https://example.com/video.mp4",
      });
      const preview = new URL(video.previewImageUrl);
      const response = await fetchHostedMedia(new URL(origin + preview.pathname + preview.search));
      expect(response.status).toBe(200);
      const previewBytes = Buffer.from(await response.arrayBuffer());
      expect(previewBytes.length).toBeGreaterThan(0);
      expect(previewBytes.length).toBeLessThanOrEqual(1_000_000);
      if (!oversized) {
        expect(previewBytes).toEqual(bytes);
      }
      const hosted = new URL(requests[0]!.messages[0]!.originalContentUrl);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000 + 1);
      expect(
        (await fetchHostedMedia(new URL(origin + hosted.pathname + hosted.search))).status,
      ).toBe(404);
    },
  );
  const outside = path.join(root, "outside.png");
  await fs.writeFile(outside, bytes);
  await expect(
    lineOutboundAdapter.sendMedia!({
      cfg,
      to: "Ufixture",
      text: "",
      mediaUrl: outside,
      mediaAccess,
    }),
  ).rejects.toThrow();
  await expect(
    lineOutboundAdapter.sendPayload!({
      cfg,
      to: "Ufixture",
      text: "",
      payload: {
        mediaUrl: "https://example.com/video.mp4",
        channelData: { line: { previewImageUrl: outside } },
      },
      mediaAccess,
    }),
  ).rejects.toThrow();
  expect(requests).toHaveLength(3);
});
