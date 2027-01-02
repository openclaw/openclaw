import { once } from "node:events";
import { createServer, request } from "node:http";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  type ClientOptions,
  WebSocket,
  WebSocketServer,
} from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../../test-support/hanging-loopback-server.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-context.js";
import { CODEX_INFERENCE_IMAGE_BUDGET } from "./inference-image-budget.js";
import { createCodexInferenceProxy, type CodexInferenceProxy } from "./inference-proxy.js";
import { MAX_BODY_BYTES, MAX_INBOUND_BODY_BYTES } from "./inference-upload.js";

const transport = vi.hoisted(() => ({
  fetch: vi.fn(),
  resolve: vi.fn(),
  upstream: "",
}));
vi.mock("openclaw/plugin-sdk/fetch-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/fetch-runtime")>()),
  createNodeProxyAgent: () => undefined,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (original) => ({
  ...(await original<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: transport.fetch,
  resolvePinnedHostnameWithPolicy: transport.resolve,
}));
vi.mock("openclaw/plugin-sdk/websocket-runtime", async (original) => {
  const actual = await original<typeof import("openclaw/plugin-sdk/websocket-runtime")>();
  return {
    ...actual,
    WebSocket: class extends actual.WebSocket {
      constructor(url: string | URL, options?: ClientOptions) {
        super(String(url).startsWith("wss:") ? transport.upstream : url, options);
      }
    },
  };
});

const MIB = 1024 * 1024;
const FINAL = '{"type":"response.completed","response":{"id":"synthetic-response"}}';
const proxies: CodexInferenceProxy[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  transport.fetch.mockReset();
  transport.resolve.mockReset().mockResolvedValue({
    hostname: "api.openai.com",
    addresses: ["127.0.0.1"],
    lookup: undefined,
  });
});
afterEach(async () => {
  for (const proxy of proxies.splice(0)) {
    proxy.close();
  }
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

const image = (label: string, bytes = 3 * MIB) => ({
  type: "input_image",
  image_url: `data:image/png;base64,${label}${"A".repeat(bytes - label.length)}`,
  detail: "original",
});
const user = (text: string, ...images: object[]) => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }, ...images],
});
/**
 * Alternates the two native shapes that carry image bytes in history: an
 * `image_generation_call` with a base64 `result`, and a `view_image` tool output.
 */
const generatedImages = (count: number) =>
  Array.from({ length: count }, (_, index) => {
    const label = `img${index}x`;
    return index % 2 === 0
      ? [
          {
            type: "image_generation_call",
            id: `ig_${index}`,
            status: "completed",
            result: `${label}${"A".repeat(3 * MIB - label.length)}`,
          },
        ]
      : [
          {
            type: "function_call",
            name: "view_image",
            call_id: `c${index}`,
            arguments: JSON.stringify({ path: `/work/render-${index}.png` }),
          },
          { type: "function_call_output", call_id: `c${index}`, output: [image(label)] },
        ];
  }).flat();
/** ~14 older 3 MiB images followed by a new text-only turn: ~42 MiB decoded. */
const oversizedHistory = (current: object = user("next turn")) => [
  user("start"),
  ...generatedImages(14),
  current,
];

const inlineLabels = (body: string) =>
  [...body.matchAll(/(?:data:image\/png;base64,|"result":")(img\d+x)/gu)].map((match) => match[1]);
const stubCount = (body: string) =>
  [...body.matchAll(/\[image omitted to fit request size: \d+ bytes; /gu)].length;

async function createProxy() {
  const proxy = await createCodexInferenceProxy({
    upstream: new URL("https://api.openai.com/v1"),
    assertCurrent: () => {},
  });
  proxies.push(proxy);
  const registration = await proxy.context.register({
    threadId: "root",
    text: "synthetic persona",
    signal: new AbortController().signal,
    assertCurrent: () => {},
  });
  const metadata = (requestKind: string) => ({
    thread_id: "root",
    "x-codex-turn-metadata": JSON.stringify({
      thread_id: "root",
      request_kind: requestKind,
      [CODEX_INFERENCE_GENERATION_KEY]: registration.generation,
    }),
  });
  return { proxy, metadata };
}

/** Captures what the relay forwards upstream over HTTP. */
function captureHttp() {
  const forwarded: Array<{ path: string; headers: Record<string, string>; body: Buffer }> = [];
  transport.fetch.mockImplementation(
    async (args: { url: string; init: RequestInit; beforeRequest?: () => void }) => {
      args.beforeRequest?.();
      forwarded.push({
        path: new URL(args.url).pathname,
        headers: args.init.headers as Record<string, string>,
        body: Buffer.from(await new Response(args.init.body).arrayBuffer()),
      });
      return { response: new Response(FINAL), release: async () => {} };
    },
  );
  return forwarded;
}

async function post(url: string, body: Buffer, headers: Record<string, string> = {}) {
  return await new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const req = request(url, { method: "POST", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.once("error", reject);
      res.once("end", () =>
        resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }),
      );
    });
    req.once("error", reject);
    req.end(body);
  });
}

/** Records the raw frames the relay forwards over the upstream WebSocket. */
async function captureWebSocket() {
  const server = createServer();
  const wss = new WebSocketServer({ server, maxPayload: MAX_INBOUND_BODY_BYTES });
  const frames: Buffer[] = [];
  wss.on("connection", (socket) => {
    socket.on("message", (bytes) => {
      frames.push(Buffer.from(bytes as Buffer));
      socket.send(FINAL);
    });
  });
  cleanups.push(async () => {
    for (const socket of wss.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  transport.upstream = "ws://127.0.0.1:" + (await listenOnLoopback(server));
  return frames;
}

async function sendFrame(proxy: CodexInferenceProxy, frame: string) {
  const socket = new WebSocket(proxy.baseUrl.replace("http:", "ws:") + "/responses");
  cleanups.push(() => socket.terminate());
  await once(socket, "open");
  const reply = once(socket, "message");
  socket.send(frame);
  return String((await reply)[0]);
}

function expectBudgeted(forwarded: string) {
  expect(Buffer.byteLength(forwarded)).toBeLessThanOrEqual(
    CODEX_INFERENCE_IMAGE_BUDGET.highWatermarkBytes,
  );
  // img99x is the current-turn image of the sampling case and is checked there.
  const kept = inlineLabels(forwarded).filter((label) => label !== "img99x");
  // The most recent images survive; older ones are replaced by stubs, oldest first.
  expect(kept.slice(-CODEX_INFERENCE_IMAGE_BUDGET.keepRecentImages)).toEqual([
    "img10x",
    "img11x",
    "img12x",
    "img13x",
  ]);
  expect(kept[0]).not.toBe("img0x");
  expect(stubCount(forwarded) + kept.length).toBe(14);
  const input = JSON.parse(forwarded).input as Array<Record<string, unknown>>;
  // The oldest generated image becomes an assistant note in the same position.
  expect(input[1]).toEqual({
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text: `[image omitted to fit request size: ${3 * MIB} bytes; generated by image_generation; view it again if needed]`,
      },
    ],
  });
  // The oldest viewed image keeps its tool result with a text part naming the path.
  expect(
    input.find((item) => item.call_id === "c1" && item.type === "function_call_output"),
  ).toMatchObject({
    output: [
      {
        type: "input_text",
        text: expect.stringContaining("view_image path /work/render-1.png"),
      },
    ],
  });
}

describe("Codex inference relay image budget", () => {
  it("reduces a sampling request between the high watermark and the relay limit", async () => {
    // Below the relay limit the dispatcher only decodes envelope fields, so the
    // budget has to decode the history itself.
    const forwarded = captureHttp();
    const { proxy, metadata } = await createProxy();
    const body = Buffer.from(
      JSON.stringify({
        model: "gpt-test",
        client_metadata: metadata("turn"),
        input: [user("start"), ...generatedImages(10), user("next turn")],
      }),
    );
    expect(body.length).toBeGreaterThan(CODEX_INFERENCE_IMAGE_BUDGET.highWatermarkBytes);
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    expect(await post(proxy.baseUrl + "/responses", body)).toEqual({ status: 200, text: FINAL });
    const sent = forwarded[0]!.body.toString();
    expect(Buffer.byteLength(sent)).toBeLessThan(CODEX_INFERENCE_IMAGE_BUDGET.highWatermarkBytes);
    expect(inlineLabels(sent).slice(-4)).toEqual(["img6x", "img7x", "img8x", "img9x"]);
    expect(stubCount(sent)).toBeGreaterThan(0);
    expect(stubCount(sent) + inlineLabels(sent).length).toBe(10);
    expect(JSON.parse(sent).instructions).toContain("synthetic persona");
  });

  it("reduces an over-cap sampling request and keeps current-turn images", async () => {
    const { proxy, metadata } = await createProxy();
    const forwarded = captureHttp();
    const body = {
      model: "synthetic",
      input: oversizedHistory(user("look at this", image("img99x", MIB))),
      client_metadata: metadata("turn"),
    };
    const wire = Buffer.from(JSON.stringify(body));
    expect(wire.length).toBeGreaterThan(MAX_BODY_BYTES);
    const result = await post(proxy.baseUrl + "/responses", wire);
    expect(result).toEqual({ status: 200, text: FINAL });
    const sent = forwarded[0]!.body.toString();
    expectBudgeted(sent);
    expect(inlineLabels(sent).at(-1)).toBe("img99x");
    expect(JSON.parse(sent).instructions).toBe("synthetic persona");
  });

  it("reduces an over-cap zstd compaction request after decoding it", async () => {
    const { proxy, metadata } = await createProxy();
    const forwarded = captureHttp();
    const body = {
      model: "synthetic",
      input: oversizedHistory(),
      client_metadata: metadata("compaction"),
    };
    const result = await post(
      proxy.baseUrl + "/responses/compact",
      zstdCompressSync(Buffer.from(JSON.stringify(body))),
      { "content-encoding": "zstd" },
    );
    expect(result).toEqual({ status: 200, text: FINAL });
    expect(forwarded[0]!.path).toBe("/v1/responses/compact");
    expectBudgeted(zstdDecompressSync(forwarded[0]!.body).toString());
  });

  it("reduces an over-cap full-history frame after a WebSocket reconnect", async () => {
    const frames = await captureWebSocket();
    const { proxy, metadata } = await createProxy();
    const frame = JSON.stringify({
      type: "response.create",
      model: "synthetic",
      input: oversizedHistory(),
      client_metadata: metadata("turn"),
    });
    expect(Buffer.byteLength(frame)).toBeGreaterThan(MAX_BODY_BYTES);
    expect(await sendFrame(proxy, frame)).toBe(FINAL);
    expectBudgeted(frames[0]!.toString());
  });

  it("forwards an incremental WebSocket delta unchanged", async () => {
    const frames = await captureWebSocket();
    const { proxy, metadata } = await createProxy();
    // Over the high watermark but within the relay limit; deltas carry only new items.
    const frame = JSON.stringify({
      type: "response.create",
      model: "synthetic",
      previous_response_id: "resp_previous",
      input: [...generatedImages(10), user("next turn")],
      client_metadata: metadata("turn"),
    });
    expect(Buffer.byteLength(frame)).toBeGreaterThan(
      CODEX_INFERENCE_IMAGE_BUDGET.highWatermarkBytes,
    );
    expect(await sendFrame(proxy, frame)).toBe(FINAL);
    const sent = JSON.parse(frames[0]!.toString());
    expect(sent.input).toEqual(JSON.parse(frame).input);
    expect(stubCount(frames[0]!.toString())).toBe(0);
  });

  it("refuses clearly when a single current-turn image exceeds the relay limit", async () => {
    const { proxy, metadata } = await createProxy();
    const forwarded = captureHttp();
    const body = {
      model: "synthetic",
      input: [user("start"), ...generatedImages(2), user("huge", image("img50x", 33 * MIB))],
      client_metadata: metadata("compaction"),
    };
    const result = await post(
      proxy.baseUrl + "/responses/compact",
      Buffer.from(JSON.stringify(body)),
    );
    expect(result.status).toBe(400);
    expect(JSON.parse(result.text)).toEqual({
      type: "error",
      status: 400,
      error: {
        type: "invalid_request_error",
        code: "request_too_large",
        message: expect.stringContaining("Request exceeds the maximum size"),
      },
    });
    expect(forwarded).toHaveLength(0);
  });

  it("refuses a body beyond the inbound read limit without forwarding it", async () => {
    const { proxy } = await createProxy();
    const forwarded = captureHttp();
    const result = await post(
      proxy.baseUrl + "/responses/compact",
      Buffer.alloc(MAX_INBOUND_BODY_BYTES + 1, 32),
    );
    expect(result.status).toBe(400);
    expect(JSON.parse(result.text).error.code).toBe("request_too_large");
    expect(forwarded).toHaveLength(0);
  });

  it("forwards a body under the high watermark byte-for-byte", async () => {
    const { proxy, metadata } = await createProxy();
    const forwarded = captureHttp();
    // Non-canonical whitespace proves the relay did not re-serialize the body.
    const wire = Buffer.from(
      JSON.stringify(
        {
          model: "synthetic",
          input: oversizedHistory().slice(0, 9),
          client_metadata: metadata("compaction"),
        },
        null,
        1,
      ),
    );
    expect(wire.length).toBeGreaterThan(8 * MIB);
    expect(wire.length).toBeLessThan(CODEX_INFERENCE_IMAGE_BUDGET.highWatermarkBytes);
    const result = await post(proxy.baseUrl + "/responses/compact", wire);
    expect(result).toEqual({ status: 200, text: FINAL });
    expect(forwarded[0]!.body.equals(wire)).toBe(true);
  });
});
