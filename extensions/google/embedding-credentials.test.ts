import type { IncomingHttpHeaders } from "node:http";
import * as providerAuth from "openclaw/plugin-sdk/provider-auth-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { createModelProviderConfig } from "../test-support/model-provider-config.test-support.js";
import { runGeminiEmbeddingBatches } from "./embedding-batch.js";
import { createGeminiEmbeddingProvider } from "./embedding-provider.js";
import { geminiMemoryEmbeddingProviderAdapter } from "./memory-embedding-adapter.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  { source: "remote", value: { source: "env", provider: "default", id: "MISSING_HEADER" } },
  { source: "provider", value: { source: "env", provider: "default", id: "MISSING_HEADER" } },
  { source: "remote", value: 42 },
  { source: "provider", value: null },
  { source: "remote", value: undefined },
])("rejects invalid $source embedding headers before egress: $value", async ({ source, value }) => {
  const fetch = vi.spyOn(globalThis, "fetch");
  // Exercise malformed/unresolved runtime input, beyond authored config validation.
  const headers = { "X-Embedding-Auth": value } as unknown as Record<string, string>;
  const path =
    source === "remote" ? "memory.search.remote.headers" : "models.providers.google.headers";

  await expect(
    createGeminiEmbeddingProvider({
      config: createModelProviderConfig({
        google: {
          baseUrl: "http://127.0.0.1:19575/v1beta",
          models: [],
          ...(source === "provider" ? { headers } : {}),
        },
      }),
      provider: "gemini",
      model: "gemini-embedding-001",
      fallback: "none",
      remote: { apiKey: "synthetic-key", ...(source === "remote" ? { headers } : {}) },
    }),
  ).rejects.toMatchObject({
    name: value && typeof value === "object" ? "UnresolvedSecretInputError" : "Error",
    message: expect.stringContaining(`${path}.X-Embedding-Auth`),
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("retains the persisted index identity for a configured billing header", async () => {
  const result = await geminiMemoryEmbeddingProviderAdapter.create({
    config: {},
    provider: "gemini",
    model: "gemini-embedding-001",
    fallback: "none",
    remote: { apiKey: "synthetic-key", headers: { "X-Goog-User-Project": "project" } },
  });
  expect(result.runtime?.cacheKeyData?.headers).toEqual([["X-Goog-User-Project", "project"]]);
});

it.each<[string, string, string | undefined]>([
  ["X-Goog-Api-Key", "synthetic-destination-key", undefined],
  ["aUtHoRiZaTiOn", "Bearer synthetic-destination-token", undefined],
  ["aUtHoRiZaTiOn", "Bearer synthetic-proxy-token", "synthetic-upstream-key"],
])(
  "pins destination %s for retries and batches without consulting Google accounts",
  async (name, value, apiKey) => {
    const account = vi
      .spyOn(providerAuth, "resolveApiKeyForProvider")
      .mockRejectedValue(new Error("unrelated account"));
    const requests: IncomingHttpHeaders[] = [];
    await withServer(
      (request, response) => {
        request.resume();
        requests.push(request.headers);
        if (requests.length === 1) {
          response.writeHead(503).end();
          return;
        }
        response.setHeader("content-type", "application/json");
        const embedding = { values: [1, 0] };
        if (request.url?.startsWith("/upload/")) {
          response.end(JSON.stringify({ file: { name: "files/input" } }));
        } else if (request.url?.endsWith(":asyncBatchEmbedContent")) {
          response.end(
            JSON.stringify({
              name: "batches/test",
              done: true,
              response: { responsesFile: "files/output" },
            }),
          );
        } else if (request.url?.includes(":download")) {
          response.end(JSON.stringify({ key: "row", embedding }) + "\n");
        } else {
          response.end(JSON.stringify({ embedding }));
        }
      },
      async (origin) => {
        const baseUrl = `${origin}/v1beta`;
        const { client, provider } = await createGeminiEmbeddingProvider({
          config: createModelProviderConfig({
            google: {
              baseUrl,
              headers: {
                [name.toLowerCase()]: {
                  source: "env",
                  provider: "default",
                  id: "SUPERSEDED_HEADER",
                },
                "x-goog-user-project": "provider-project",
              },
              models: [],
            },
          }),
          provider: "gemini",
          model: "gemini-embedding-001",
          fallback: "none",
          remote: { apiKey, headers: { [name]: value, "x-goog-user-project": "" } },
        });
        await expect(provider.embed("synthetic query", { inputType: "query" })).resolves.toEqual([
          1, 0,
        ]);
        await expect(
          runGeminiEmbeddingBatches({
            gemini: client,
            agentId: "main",
            wait: true,
            pollIntervalMs: 1,
            timeoutMs: 5000,
            concurrency: 1,
            requests: [
              { custom_id: "row", request: { content: { parts: [{ text: "document" }] } } },
            ],
          }),
        ).resolves.toEqual(new Map([["row", [1, 0]]]));
        expect(account).not.toHaveBeenCalled();
        expect(requests).toHaveLength(5);
        for (const headers of requests) {
          expect(headers[name.toLowerCase()]).toBe(value);
          expect(
            headers[name.toLowerCase() === "authorization" ? "x-goog-api-key" : "authorization"],
          ).toBe(apiKey);
          expect(headers["x-goog-user-project"]).toBe("");
        }
      },
    );
  },
);
