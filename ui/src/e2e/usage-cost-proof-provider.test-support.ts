import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeReply } from "../../../test/helpers/fake-model-transports.ts";

export const PROOF_LARGE_MODEL = "proof-large";
export const PROOF_SMALL_MODEL = "proof-small";

const LARGE_INPUT_TOKENS = 250_000;
const SMALL_INPUT_TOKENS = 50_000;
const DEFAULT_INPUT_TOKENS = 1_000;

function readRequestModel(body: string): string {
  try {
    const parsed = JSON.parse(body) as { model?: unknown };
    return typeof parsed.model === "string" ? parsed.model : "";
  } catch {
    return "";
  }
}

function inputTokensForModel(model: string): number {
  if (model === PROOF_LARGE_MODEL) {
    return LARGE_INPUT_TOKENS;
  }
  if (model === PROOF_SMALL_MODEL) {
    return SMALL_INPUT_TOKENS;
  }
  return DEFAULT_INPUT_TOKENS;
}

export type UsageCostProofProvider = {
  origin: string;
  stop: () => Promise<void>;
};

export async function startUsageCostProofProvider(): Promise<UsageCostProofProvider> {
  let ordinal = 0;
  const server: Server = createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/catalog")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ providers: [] }));
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const model = readRequestModel(body);
      const inputTokens = inputTokensForModel(model);
      ordinal += 1;
      writeReply("openai-responses", response, { text: "Usage proof reply." }, ordinal, {
        inputTokens,
        model,
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

export const usageCostProofModels: Array<Record<string, unknown>> = [
  {
    id: PROOF_LARGE_MODEL,
    name: "Proof large model",
    cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096,
  },
  {
    id: PROOF_SMALL_MODEL,
    name: "Proof small model",
    cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64_000,
    maxTokens: 4096,
  },
];
