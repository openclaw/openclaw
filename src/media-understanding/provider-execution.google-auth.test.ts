import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createApiKeyCredential,
  createOAuthRefreshCredential,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRequestUrl } from "../plugin-sdk/request-url.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../test-utils/plugin-registration.js";
import {
  createRequestCaptureJsonFetch,
  installPinnedHostnameTestHooks,
} from "./audio.test-helpers.js";
import {
  executeProviderRequest,
  hasProviderAuthAvailable,
  isAudioModelEntryAvailable,
  resolveProviderExecutionAuth,
} from "./provider-execution.js";

installPinnedHostnameTestHooks();

const planProfile = "google:plan";
const keyProfile = "google:api-key";

describe.each(["audio", "video"] as const)("Google %s execution authentication", (capability) => {
  it.each([
    { source: "plan only", available: false },
    { source: "environment key with plan-only order", available: true },
    { source: "stored key in order", available: true },
    { source: "stored key outside plan-only order", available: false },
  ] as const)("uses compatible credentials: $source", async ({ source, available }) => {
    const environmentKey = source === "environment key with plan-only order";
    const storedKey = source.startsWith("stored key");
    await withOpenClawTestState(
      {
        label: `google-${capability}-auth`,
        env: {
          OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(process.cwd(), "extensions"),
          GEMINI_API_KEY: environmentKey ? "synthetic-gemini-key" : "",
          GOOGLE_API_KEY: "",
          GEMINI_API_KEYS: "",
          GOOGLE_API_KEYS: "",
        },
      },
      async (state) => {
        const agentDir = state.agentDir();
        await persistAuthProfileBatch({
          agentDir,
          profiles: [
            {
              profileId: planProfile,
              credential: createOAuthRefreshCredential({
                provider: "google",
                access: "synthetic-plan-access",
                refresh: "synthetic-plan-refresh",
                expires: Date.now() + 3_600_000,
              }),
            },
            ...(storedKey
              ? [
                  {
                    profileId: keyProfile,
                    credential: createApiKeyCredential("google", "synthetic-gemini-key"),
                  },
                ]
              : []),
          ],
        });
        const cfg: OpenClawConfig = {
          plugins: { entries: { google: { enabled: true } } },
          auth: {
            order: {
              google: source === "stored key in order" ? [planProfile, keyProfile] : [planProfile],
            },
          },
        };
        const { default: plugin } = await loadBundledPluginFacade<{
          default: Parameters<typeof registerProviderPlugin>[0]["plugin"];
        }>({ pluginId: "google", artifactBasename: "index.js" });
        const registered = await registerProviderPlugin({ plugin, id: "google", name: "Google" });
        const provider = requireRegisteredProvider(registered.mediaProviders, "google");
        const pluginRegistry = createEmptyPluginRegistry();
        pluginRegistry.providers.push({
          pluginId: "google",
          source: path.resolve("extensions/google/index.ts"),
          provider: requireRegisteredProvider(registered.providers, "google"),
        });
        await withPluginRuntimeGenerationScope(
          {
            pluginRegistry,
            metadataSnapshot: createPluginMetadataSnapshotFixture({
              plugins: [
                {
                  id: "google",
                  providers: ["google"],
                  enabledByDefault: true,
                  setup: {
                    providers: [{ id: "google", envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] }],
                  },
                },
              ],
            }),
          },
          async () => {
            const params = {
              capability,
              cfg,
              agentDir,
              entry: { provider: "google", model: "gemini-3-flash-preview" },
              providerId: "google",
              provider,
            };
            const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
              candidates: [{ content: { parts: [{ text: "Fixture media description" }] } }],
            });
            const send = capability === "audio" ? provider.transcribeAudio : provider.describeVideo;
            expect(send).toBeTypeOf("function");
            const execute = async () => {
              const auth = await resolveProviderExecutionAuth(params);
              return executeProviderRequest("google", auth, (requestAuth) =>
                send!({
                  ...requestAuth,
                  buffer: Buffer.from("synthetic-media"),
                  fileName: capability === "audio" ? "fixture.wav" : "fixture.mp4",
                  model: params.entry.model,
                  timeoutMs: 1500,
                  fetchFn,
                }),
              );
            };
            const ready =
              capability === "audio"
                ? await isAudioModelEntryAvailable({
                    ...params,
                    providerRegistry: new Map([["google", provider]]),
                  })
                : await hasProviderAuthAvailable({
                    capability,
                    cfg,
                    agentDir,
                    provider: params.providerId,
                  });
            expect(ready).toBe(available);
            if (!available) {
              await expect(execute()).rejects.toMatchObject({
                code: "missing-provider-auth",
                provider: "google",
              });
              expect(getRequest().url).toBeNull();
              return;
            }
            await expect(execute()).resolves.toMatchObject({ text: "Fixture media description" });
            const { url, init } = getRequest();
            expect(url).toBe(
              "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent",
            );
            const headers = new Headers(init?.headers);
            expect(headers.get("x-goog-api-key")).toBe("synthetic-gemini-key");
            expect(headers.get("authorization")).toBeNull();
          },
        );
      },
    );
  });
});

it.each([
  {
    source: "a selected key",
    profile: "google-vertex:audio",
    apiKey: "synthetic-vertex-key",
    otherVertexKey: "synthetic-other-vertex-key",
  },
  { source: "the Google login", authorization: "Bearer synthetic-adc-token" },
])("does not retry rate-limited Vertex audio from $source with another key", async (testCase) => {
  await withTestDir({ prefix: "openclaw-vertex-audio-auth-" }, async (dir) => {
    const credentialsPath = path.join(dir, "adc.json");
    await writeFile(
      credentialsPath,
      JSON.stringify({
        type: "authorized_user",
        client_id: "synthetic-client",
        client_secret: "synthetic-secret",
        refresh_token: "synthetic-refresh",
      }),
      { mode: 0o600 },
    );
    await withOpenClawTestState(
      {
        label: "google-vertex-audio-auth",
        env: {
          OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(process.cwd(), "extensions"),
          GOOGLE_APPLICATION_CREDENTIALS: credentialsPath,
          GOOGLE_CLOUD_PROJECT: "vertex-project",
          GOOGLE_CLOUD_LOCATION: "us-central1",
          GOOGLE_CLOUD_API_KEY: testCase.otherVertexKey,
          GOOGLE_VERTEX_API_KEYS: "synthetic-vertex-rotation-key",
          GEMINI_API_KEY: "synthetic-gemini-key",
          GEMINI_API_KEYS: "synthetic-gemini-list-key",
          GOOGLE_API_KEY: "synthetic-google-key",
        },
      },
      async (state) => {
        const agentDir = state.agentDir();
        const { profile, apiKey } = testCase;
        if (profile && apiKey) {
          await persistAuthProfileBatch({
            agentDir,
            profiles: [
              { profileId: profile, credential: createApiKeyCredential("google-vertex", apiKey) },
            ],
          });
        }
        const { default: plugin } = await loadBundledPluginFacade<{
          default: Parameters<typeof registerProviderPlugin>[0]["plugin"];
        }>({ pluginId: "google", artifactBasename: "index.js" });
        const registered = await registerProviderPlugin({ plugin, id: "google", name: "Google" });
        const provider = requireRegisteredProvider(registered.mediaProviders, "google-vertex");
        const auth = await resolveProviderExecutionAuth({
          capability: "audio",
          cfg: {},
          agentDir,
          entry: { provider: "google-vertex", model: "gemini-2.5-flash", profile },
          providerId: "google-vertex",
          provider,
        });
        const sent: Array<{ apiKey: string | null; authorization: string | null }> = [];
        const fetchFn = withFetchPreconnect(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            if (resolveRequestUrl(input) === "https://oauth2.googleapis.com/token") {
              return Response.json({ access_token: "synthetic-adc-token", expires_in: 3600 });
            }
            const headers = new Headers(init?.headers);
            sent.push({
              apiKey: headers.get("x-goog-api-key"),
              authorization: headers.get("authorization"),
            });
            return Response.json(
              { error: { message: "Rate limit exceeded", status: "RESOURCE_EXHAUSTED" } },
              { status: 429 },
            );
          },
        );
        await expect(
          executeProviderRequest("google-vertex", auth, (requestAuth) =>
            provider.transcribeAudio!({
              ...requestAuth,
              buffer: Buffer.from("synthetic-media"),
              fileName: "fixture.wav",
              timeoutMs: 1500,
              fetchFn,
            }),
          ),
        ).rejects.toThrow("429");
        expect(sent).toEqual([
          { apiKey: apiKey ?? null, authorization: testCase.authorization ?? null },
        ]);
      },
    );
  });
});
