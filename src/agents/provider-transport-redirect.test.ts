import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { getAiTransportHost, runWithAiTransportHost } from "../../packages/ai/src/host.js";
import { streamOpenAICodexResponses } from "../../packages/ai/src/providers/openai-chatgpt-responses.js";
import { createJwt } from "../../packages/ai/src/providers/openai-chatgpt-responses.test-helpers.js";
import { createAnthropicMessagesTransportStreamFn } from "../../packages/ai/src/transports/anthropic-transport-stream.js";
import { modelRequestBodyState } from "../../packages/ai/src/transports/model-request-body.js";
import { createOpenAICompletionsTransportStreamFn } from "../../packages/ai/src/transports/openai-completions-transport.js";
import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "../../packages/ai/src/transports/openai-responses-client.js";
import * as httpFixtures from "../../test/helpers/gateway-integration-fixtures.js";
import { createDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import { attachModelProviderRequestTransport } from "./provider-request-config.js";
import { buildGuardedModelFetch } from "./provider-transport-fetch.js";
import type { StreamFn } from "./runtime/index.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const RESULT = "the saved result";
type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;
let handle: Handler;
let origin: string;
let otherOrigin: string;
const servers: ReturnType<typeof createServer>[] = [];

beforeAll(async () => {
  const listen = async () => {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const sent = Buffer.concat(chunks);
        const isPacked = sent.length > 0 && request.headers["content-encoding"] === "zstd";
        handle(request, response, (isPacked ? zstdDecompressSync(sent) : sent).toString("utf8"));
      });
    });
    servers.push(server);
    return await httpFixtures.listenLoopback(server);
  };
  origin = await listen();
  otherOrigin = await listen();
});
afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
  }
});
afterAll(async () => {
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
});

const routes: Record<string, { api: string; stream: unknown; managed?: boolean }> = {
  Responses: { api: "openai-responses", stream: createOpenAIResponsesTransportStreamFn() },
  Azure: { api: "azure-openai-responses", stream: createAzureOpenAIResponsesTransportStreamFn() },
  Completions: { api: "openai-completions", stream: createOpenAICompletionsTransportStreamFn() },
  Anthropic: { api: "anthropic-messages", stream: createAnthropicMessagesTransportStreamFn() },
  ChatGPT: { api: "openai-chatgpt-responses", stream: streamOpenAICodexResponses, managed: true },
  "ChatGPT on plain fetch": {
    api: "openai-chatgpt-responses",
    stream: streamOpenAICodexResponses,
    managed: false,
  },
};

async function send(
  { api, stream, managed }: (typeof routes)[string],
  {
    steps,
    ...extra
  }: {
    steps: (string | number)[];
    maxRetries?: number;
    onPayload?: (payload: unknown) => unknown;
  },
) {
  const pending = [...steps];
  let answered = "";
  handle = (_request, response, body) => {
    const step = pending.shift();
    if (typeof step === "string") {
      const [status, target] = step.split(" ");
      const location = `${target === "other" ? otherOrigin : origin}/hop-${pending.length}`;
      response.writeHead(Number(status), { location }).end();
      return;
    }
    answered = body;
    if (step !== 200) {
      const error = { code: "previous_response_not_found", message: "Previous response not found" };
      response.writeHead(step ?? 500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" }).end("data: {}\n\n");
  };
  const model = attachModelProviderRequestTransport(
    makeProviderModelFixture({
      provider:
        { "anthropic-messages": "anthropic", "openai-chatgpt-responses": "openai" }[api] ??
        "loopback",
      api,
      id: "redirects",
      baseUrl: origin,
    } as never),
    { allowPrivateNetwork: true },
  );
  let texts: string[] = [];
  const observed: StreamFn = (requested, context, options) => {
    modelRequestBodyState(options!).onDispatch = (read) => {
      texts = read?.() ?? [];
    };
    return (stream as StreamFn)(requested, context, options);
  };
  const call = wrapStreamFnWithDiagnosticModelCallEvents(observed, {
    runId: "run",
    provider: model.provider,
    model: model.id,
    api,
    trace: createDiagnosticTraceContext(),
    nextCallId: () => "call",
  } as Parameters<typeof wrapStreamFnWithDiagnosticModelCallEvents>[1]);
  await runWithAiTransportHost(
    {
      ...getAiTransportHost(),
      buildModelFetch: buildGuardedModelFetch,
      ...(managed === undefined ? {} : { requiresManagedTransport: () => managed }),
    },
    async () => {
      const messages = [{ role: "user" as const, content: RESULT, timestamp: 1 }];
      const options = { apiKey: createJwt(), transport: "sse" as const, ...extra };
      await (await call(model, { messages }, options)).result();
    },
  );
  if (pending.length > 0) {
    throw new Error(`unused: ${pending.join(", ")}`);
  }
  return { isConfirmed: texts.includes(RESULT), wasAnswered: answered.includes(RESULT) };
}

const chains: { steps: (string | number)[]; keepsInput: boolean }[] = [
  { steps: [200], keepsInput: true },
  ...[301, 302, 303].flatMap((status) =>
    ["same", "other"].map((target) => ({
      steps: [`${status} ${target}`, 200],
      keepsInput: false,
    })),
  ),
  ...[307, 308].flatMap((status) => [
    { steps: [`${status} same`, 200], keepsInput: true },
    { steps: [`${status} other`, 200], keepsInput: false },
  ]),
  { steps: ["307 same", "303 same", 200], keepsInput: false },
  { steps: ["303 other", "307 same", 200], keepsInput: false },
];

it.each(
  Object.entries(routes).flatMap(([name, route]) =>
    chains.map(({ steps, keepsInput }) => ({ name, route, steps, keepsInput })),
  ),
)("$name confirms the input after $steps only if the answered request held it", async (row) => {
  const { isConfirmed, wasAnswered } = await send(row.route, row);
  const followsItself = row.route.managed === false && row.steps.length > 1;
  expect(isConfirmed).toBe(row.keepsInput && !followsItself);
  if (isConfirmed) {
    expect(wasAnswered).toBe(true);
  }
});

it.each([
  { steps: [400, "303 same", 200], isConfirmed: false },
  { steps: ["303 same", 400, 200], isConfirmed: true },
])("counts only the last request of our own Responses retry: $steps", async (row) => {
  const onPayload = (payload: unknown) => ({
    ...(payload as object),
    previous_response_id: "resp_gone",
  });
  const sent = await send(routes.Responses!, { steps: row.steps, onPayload });
  expect(sent).toEqual({ isConfirmed: row.isConfirmed, wasAnswered: row.isConfirmed });
});

it.each(Object.keys(routes))("%s leaves retries to us", async (name) => {
  await expect(send(routes[name]!, { steps: [500, 200], maxRetries: 2 })).rejects.toThrow(
    "unused: 200",
  );
});
