import "../test-utils/prepare-compiled-subprocesses.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { inspect } from "node:util";
import { afterEach, expect, it } from "vitest";
import * as httpFixtures from "../../test/helpers/gateway-integration-fixtures.js";
import {
  ProviderHttpError,
  summarizeProviderTransportError,
} from "../agents/provider-http-errors.js";
import { openAICompatibleEmbeddingProviderAdapter } from "./openai-compatible-embedding-provider.js";

const servers = new Set<ReturnType<typeof createServer>>();

afterEach(async () => {
  await Promise.all(
    Array.from(servers, async (server) => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
      servers.delete(server);
    }),
  );
});

it.each<[string, number, number, string?, string?, string?, number?]>([
  ["short rate-limit", 0, 0, "rate_limit_exceeded", "rate_limit_error", "4", 4_000],
  ["complete long quota", 1_200, 0, "insufficient_quota", "insufficient_quota"],
  ["byte-limited error", 0, 9 * 1024],
])(
  "OpenAI-compatible embeddings: preserves %s metadata and redacts credentials",
  async (_label, padding, credentialPadding, code, errorType, retryAfter, retryAfterMs) => {
    const tokenPrefix = "secret-reflected-token";
    const token = `${tokenPrefix}${"q".repeat(credentialPadding)}`;
    const body = JSON.stringify({
      error: {
        message: `${padding || credentialPadding ? "Request rejected" : "Quota exhausted"} for ${token}${"x".repeat(padding)}`,
        type: errorType,
        code,
        attempt: 1,
      },
    });
    if (credentialPadding) {
      expect(Buffer.byteLength(body)).toBeGreaterThan(8 * 1024);
    } else if (padding) {
      expect(body.length).toBeGreaterThan(1_000);
      expect(Buffer.byteLength(body)).toBeLessThan(8 * 1024);
    }
    const server = createServer((request, response) => {
      request.resume();
      request.once("end", () => {
        expect(request.headers.authorization).toBe(`Bearer ${token}`);
        expect(request.headers["x-proxy-auth"]).toBe("Key 1");
        expect(request.headers["x-control-secret"]).toBe("Key insufficient_quota");
        response.writeHead(429, {
          "content-type": "application/json",
          ...(retryAfter ? { "retry-after": retryAfter } : {}),
        });
        response.end(body);
      });
    });
    servers.add(server);
    const origin = await httpFixtures.listenLoopback(server);

    const result = await openAICompatibleEmbeddingProviderAdapter.create({
      config: {},
      provider: "openai-compatible",
      model: "text-embedding-bge-m3",
      dimensions: 3,
      remote: {
        baseUrl: `${origin}/v1`,
        apiKey: token,
        headers: { "X-Proxy-Auth": "Key 1", "X-Control-Secret": "Key insufficient_quota" },
      },
    });
    if (!result.provider) {
      throw new Error("expected OpenAI-compatible embedding provider");
    }

    const error = await result.provider.embed("hello").catch((cause: unknown) => cause);
    const failure = error as ProviderHttpError;
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(error).toMatchObject({ status: 429, code, errorType, retryAfterMs });
    expect(failure.message).toContain(
      "openai-compatible embeddings failed (model: text-embedding-bge-m3, batch size: 1): HTTP 429",
    );
    expect(failure.message).not.toContain(tokenPrefix);
    expect(failure.errorBody).not.toContain(tokenPrefix);
    expect(JSON.stringify(failure)).not.toContain("insufficient_quota");
    expect(inspect(failure)).not.toContain("insufficient_quota");
    expect(summarizeProviderTransportError(failure)).not.toContain("insufficient_quota");
    if (credentialPadding) {
      expect(failure.message).toContain("Request rejected for ***");
      expect(failure.errorBody).toContain("Request rejected for ***");
    }
  },
);
