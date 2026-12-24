import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const PROOF_LARGE_MODEL = "proof-large";
export const PROOF_SMALL_MODEL = "proof-small";

const LARGE_INPUT_TOKENS = 250_000;
const SMALL_INPUT_TOKENS = 50_000;
const DEFAULT_INPUT_TOKENS = 1_000;
const OUTPUT_TOKENS = 5;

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
      const item = {
        type: "message",
        id: `msg_proof_${ordinal}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Usage proof reply.", annotations: [] }],
      };
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.end(
        [
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: `resp_proof_${ordinal}`,
              object: "response",
              status: "completed",
              model,
              output: [item],
              usage: {
                input_tokens: inputTokens,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens: OUTPUT_TOKENS,
                total_tokens: inputTokens + OUTPUT_TOKENS,
              },
            },
          },
        ]
          .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
          .join(""),
      );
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
