import { randomUUID } from "node:crypto";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshotsAsync,
} from "openclaw/plugin-sdk/agent-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import * as ssrf from "openclaw/plugin-sdk/ssrf-runtime";
import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { LLAMA_CPP_PROVIDER_ID } from "./src/defaults.js";
import { embeddingMedia } from "./src/embedding-media.runtime.js";

const profileId = "llama-cpp:managed";
const token = randomUUID();
const literal = randomUUID();
const explicit = "Custom " + randomUUID();

afterEach(() => {
  vi.unstubAllEnvs();
  clearRuntimeAuthProfileStoreSnapshots();
});

it("opts a private media POST out of debug capture without dropping custom credentials", async () => {
  const request = vi.spyOn(ssrf, "fetchWithSsrFGuard");
  try {
    let authorized = false;
    await withServer(
      (req, res) => {
        req.resume();
        authorized = req.headers["x-workspace-access"] === literal;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
      },
      async (origin) => {
        const provider: ModelProviderConfig = {
          api: "openai-completions",
          baseUrl: origin + "/v1",
          localService: { command: "/fixture/llama-server" },
          models: [],
          headers: { "X-Workspace-Access": literal },
        };
        const media = embeddingMedia(["image"], provider, {
          config: { models: { providers: { [LLAMA_CPP_PROVIDER_ID]: provider } } },
          model: "local",
        });
        await media.embedBatch(
          [{ text: "", parts: [{ type: "inline-data", mimeType: "image/png", data: "AA==" }] }],
          undefined,
          undefined,
        );
      },
    );
    expect(authorized).toBe(true);
    expect(request.mock.calls.map(([options]) => options.capture)).toEqual([false]);
  } finally {
    request.mockRestore();
  }
});

it.each([
  { source: "bound profile", apiKey: profileId, expected: `Bearer ${token}` },
  { source: "literal key", apiKey: literal, expected: `Bearer ${literal}` },
  { source: "local marker", apiKey: "llama-cpp-local", expected: "Bearer llama-cpp-local" },
  { source: "explicit header", apiKey: profileId, authorization: explicit, expected: explicit },
  { source: "no key", apiKey: undefined, expected: null },
])(
  "uses $source for both the managed media lease and request",
  async ({ apiKey, authorization, expected }) => {
    await withTempDir("llama-cpp-media-auth-", async (agentDir) => {
      vi.stubEnv("LLAMA_SERVER_API_KEY", randomUUID());
      await replaceRuntimeAuthProfileStoreSnapshotsAsync([
        {
          agentDir,
          store: {
            version: 1,
            profiles: { [profileId]: { type: "token", provider: LLAMA_CPP_PROVIDER_ID, token } },
          },
        },
      ]);
      let leaseAuthorized = false;
      await withServer(
        (req, res) => {
          req.resume();
          if (
            (req.headers.authorization ?? null) !== expected ||
            req.headers["x-tenant"] !== "local"
          ) {
            res.writeHead(401).end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
        },
        async (origin) => {
          const provider: ModelProviderConfig = {
            api: "openai-completions",
            baseUrl: origin + "/v1",
            localService: { command: "/fixture/llama-server" },
            models: [],
            apiKey,
            headers: {
              " ": "ignored",
              " X-Tenant ": "local",
              ...(authorization ? { Authorization: authorization } : {}),
            },
          };
          const media = embeddingMedia(["image"], provider, {
            agentDir,
            config: { models: { providers: { [LLAMA_CPP_PROVIDER_ID]: provider } } },
            model: "local",
          });
          const vectors = await media.embedBatch(
            [{ text: "", parts: [{ type: "inline-data", mimeType: "image/png", data: "AA==" }] }],
            undefined,
            async ({ headers }) => {
              leaseAuthorized = new Headers(headers).get("authorization") === expected;
              return undefined;
            },
          );
          expect(leaseAuthorized).toBe(true);
          expect(vectors).toEqual([[1, 0]]);
        },
      );
    });
  },
);
