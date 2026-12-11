import type { IncomingHttpHeaders } from "node:http";
import { withEnvAsync, withServer } from "openclaw/plugin-sdk/test-env";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, vi } from "vitest";
import { createModelProviderConfig } from "../test-support/model-provider-config.test-support.js";
import { createGeminiEmbeddingProvider } from "./embedding-provider.js";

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

it("keeps an empty remote override from inheriting Google's billing header", async () => {
  const requests: IncomingHttpHeaders[] = [];
  await withServer(
    (request, response) => {
      request.resume();
      requests.push(request.headers);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ embedding: { values: [1, 0] } }));
    },
    async (origin) => {
      const baseUrl = `${origin}/v1beta`;
      const { provider } = await createGeminiEmbeddingProvider({
        config: createModelProviderConfig({
          google: {
            baseUrl,
            headers: { "x-goog-user-project": "provider-project" },
            models: [],
          },
        }),
        provider: "gemini",
        model: "gemini-embedding-001",
        fallback: "none",
        remote: { apiKey: "synthetic-key", headers: { "x-goog-user-project": "" } },
      });
      await expect(provider.embed("synthetic query", { inputType: "query" })).resolves.toEqual([
        1, 0,
      ]);
      expect(requests).toMatchObject([{ "x-goog-user-project": "" }]);
    },
  );
});

it.each(["stored profile", "environment", "provider config"] as const)(
  "rejects plan-only embedding auth before egress, then recovers with a key from %s",
  async (source) => {
    await withOpenClawTestState(
      {
        layout: "state-only",
        env: { GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined },
      },
      async (state) => {
        const planProfile = "google:plan-account";
        const keyProfile = "google:gemini-key";
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            [planProfile]: {
              type: "oauth",
              provider: "google",
              access: "synthetic-plan-access",
              refresh: "synthetic-plan-refresh",
              expires: Date.now() + 3_600_000,
              accountId: "synthetic-plan-account",
            },
            [keyProfile]: {
              type: "api_key",
              provider: "google",
              key: "synthetic-stored-key",
            },
          },
        });
        const requests: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
        await withServer(
          (request, response) => {
            request.resume();
            requests.push({ url: request.url, headers: request.headers });
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ embedding: { values: [1, 0] } }));
          },
          async (origin) => {
            const config = {
              ...createModelProviderConfig({
                google: { baseUrl: `${origin}/v1beta`, models: [] },
              }),
              auth: { order: { google: [planProfile] } },
            };
            const options = {
              config,
              agentDir: state.agentDir(),
              provider: "gemini",
              model: "gemini-embedding-001",
              fallback: "none" as const,
            };
            const fetch = vi.spyOn(globalThis, "fetch");
            await expect(createGeminiEmbeddingProvider(options)).rejects.toThrow(
              'No API key found for provider "google"',
            );
            expect(fetch).not.toHaveBeenCalled();
            expect(requests).toEqual([]);

            const expectedKey =
              source === "stored profile" ? "synthetic-stored-key" : "synthetic-direct-key";
            if (source === "stored profile") {
              config.auth.order.google.push(keyProfile);
            }
            const { provider } = await withEnvAsync(
              { GEMINI_API_KEY: source === "environment" ? expectedKey : undefined },
              () =>
                createGeminiEmbeddingProvider({
                  ...options,
                  config:
                    source === "provider config"
                      ? {
                          ...config,
                          models: {
                            providers: {
                              google: { ...config.models.providers.google, apiKey: expectedKey },
                            },
                          },
                        }
                      : config,
                }),
            );
            await expect(
              provider.embed("synthetic query", { inputType: "query" }),
            ).resolves.toEqual([1, 0]);
            expect(requests).toEqual([
              {
                url: "/v1beta/models/gemini-embedding-001:embedContent",
                headers: expect.objectContaining({ "x-goog-api-key": expectedKey }),
              },
            ]);
            expect(requests[0]?.headers.authorization).toBeUndefined();
          },
        );
      },
    );
  },
);
