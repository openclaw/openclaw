import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { streamSimpleAnthropic } from "../providers/anthropic.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import {
  anthropicContentBlockDelta,
  anthropicContentBlockStart,
  anthropicMessageDelta,
  anthropicMessageStart,
  makeAnthropicTransportModel,
} from "./anthropic-transport-stream.test-support.js";

type Received = {
  path: string | undefined;
  encoding: string | undefined;
  bytes: number;
  text: string | undefined;
};

const reply = [
  anthropicMessageStart({ id: "msg_1", usage: { input_tokens: 1, output_tokens: 0 } }),
  anthropicContentBlockStart(0, { type: "text", text: "" }),
  anthropicContentBlockDelta(0, { type: "text_delta", text: "answer" }),
  { type: "content_block_stop", index: 0 },
  anthropicMessageDelta({ stop_reason: "end_turn" }, { input_tokens: 1, output_tokens: 1 }),
  { type: "message_stop" },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join("");
const answer = [expect.objectContaining({ type: "text", text: "answer" })];
const prompt = "the same tool output line\n".repeat(2000);
const host = getAiTransportHost();
let server: Server | undefined;

async function startEndpoint(
  options: { traceHeader: boolean; decodes: boolean },
  otherPath?: string,
) {
  const received: Received[] = [];
  const respond = (request: IncomingMessage, response: ServerResponse, body: Buffer) => {
    const encoding = request.headers["content-encoding"];
    const other = otherPath !== undefined && request.url?.startsWith(otherPath);
    const readable = encoding === undefined || (encoding === "zstd" && options.decodes && !other);
    received.push({
      path: request.url,
      encoding,
      bytes: body.length,
      text: readable ? String(encoding ? zstdDecompressSync(body) : body) : undefined,
    });
    if (options.traceHeader && !other) {
      response.setHeader("X-CPA-TRACE-ID", "trace");
    }
    if (!readable) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end('{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}');
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(reply);
  };
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => respond(request, response, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => {
    server?.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected loopback address");
  }
  return { received, baseUrl: `http://127.0.0.1:${address.port}` };
}

beforeAll(() => {
  configureAiTransportHost({ ...host, buildModelFetch: () => globalThis.fetch });
});
afterAll(() => {
  configureAiTransportHost(host);
});
afterEach(async () => {
  vi.restoreAllMocks();
  server?.closeAllConnections();
  await new Promise((resolve) => {
    server?.close(resolve);
  });
});

describe.each([
  ["transport", createAnthropicMessagesTransportStreamFn()],
  ["provider", streamSimpleAnthropic],
] as const)("Anthropic request compression through the %s stream", (_name, streamFn) => {
  async function runTurns(baseUrl: string, count: number) {
    const model = makeAnthropicTransportModel({ provider: "proxy", baseUrl });
    const answers: unknown[] = [];
    for (let turn = 0; turn < count; turn++) {
      const stream = await streamFn(
        model,
        { messages: [makeUserMessage(prompt, 0)] },
        { apiKey: "test-key" },
      );
      answers.push((await stream.result()).content);
    }
    return answers;
  }

  it("sends the same JSON compressed once the endpoint identifies as CLIProxyAPI", async () => {
    const { received, baseUrl } = await startEndpoint({ traceHeader: true, decodes: true });

    expect(await runTurns(baseUrl, 2)).toEqual([answer, answer]);

    const [first, second] = received;
    expect(received.map(({ encoding }) => encoding)).toEqual([undefined, "zstd"]);
    expect(second?.text).toBe(first?.text);
    expect(second?.bytes).toBeLessThan((first?.bytes ?? 0) / 2);
  });

  it("completes every turn and stops compressing when the proxy cannot decode", async () => {
    const { received, baseUrl } = await startEndpoint({ traceHeader: true, decodes: false });

    expect(await runTurns(baseUrl, 3)).toEqual([answer, answer, answer]);

    expect(received.map(({ encoding }) => encoding)).toEqual([
      undefined,
      "zstd",
      undefined,
      undefined,
    ]);
    expect(new Set(received.filter(({ text }) => text).map(({ text }) => text)).size).toBe(1);
  });

  it("keeps another endpoint on the same host plain", async () => {
    const { received, baseUrl } = await startEndpoint(
      { traceHeader: true, decodes: true },
      "/legacy",
    );

    for (const path of ["/cpa", "/legacy", "/cpa", "/legacy"]) {
      expect(await runTurns(`${baseUrl}${path}`, 1)).toEqual([answer]);
    }

    expect(received.map(({ path, encoding }) => [path, encoding])).toEqual([
      ["/cpa/v1/messages", undefined],
      ["/legacy/v1/messages", undefined],
      ["/cpa/v1/messages", "zstd"],
      ["/legacy/v1/messages", undefined],
    ]);
  });

  it("never compresses for an endpoint that does not identify itself", async () => {
    const { received, baseUrl } = await startEndpoint({ traceHeader: false, decodes: false });

    expect(await runTurns(baseUrl, 3)).toEqual([answer, answer, answer]);

    expect(received.map(({ encoding }) => encoding)).toEqual([undefined, undefined, undefined]);
  });

  it("sends plain requests without an error when zstd is unavailable", async () => {
    const getBuiltinModule = process.getBuiltinModule.bind(process);
    vi.spyOn(process, "getBuiltinModule").mockImplementation((id: string) =>
      id === "node:zlib" ? undefined : getBuiltinModule(id),
    );
    const { received, baseUrl } = await startEndpoint({ traceHeader: true, decodes: true });

    expect(await runTurns(baseUrl, 2)).toEqual([answer, answer]);

    expect(received.map(({ encoding }) => encoding)).toEqual([undefined, undefined]);
  });
});
