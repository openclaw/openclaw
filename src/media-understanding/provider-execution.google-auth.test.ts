import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createApiKeyCredential,
  createOAuthRefreshCredential,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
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
  isMediaModelEntryAvailable,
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
        const limited = "google:limited";
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            [planProfile]: createOAuthRefreshCredential({
              provider: "google",
              access: "synthetic-plan-access",
              refresh: "synthetic-plan-refresh",
              expires: Date.now() + 3_600_000,
            }),
            ...(storedKey && {
              [limited]: createApiKeyCredential("google", "limited-key"),
              [keyProfile]: createApiKeyCredential("google", "synthetic-gemini-key"),
            }),
          },
          usageStats: storedKey
            ? {
                [limited]: {
                  cooldownModel: "gemini-3-flash-preview",
                  cooldownReason: "rate_limit",
                  cooldownUntil: Date.now() + 60_000,
                },
              }
            : undefined,
        });
        const cfg: OpenClawConfig = {
          plugins: { entries: { google: { enabled: true } } },
          auth: {
            order: {
              google:
                source === "stored key in order"
                  ? [planProfile, limited, keyProfile]
                  : [planProfile],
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
              entry: { provider: "google", model: "gemini-3-flash" },
              providerId: "google",
              provider,
            };
            const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
              candidates: [{ content: { parts: [{ text: "Fixture media description" }] } }],
            });
            const send = capability === "audio" ? provider.transcribeAudio : provider.describeVideo;
            expect(send).toBeTypeOf("function");
            const execute = async () => {
              const auth = await resolveProviderExecutionAuth({
                ...params,
                modelId: params.entry.model,
              });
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
            expect(
              await isMediaModelEntryAvailable({
                ...params,
                providerRegistry: new Map([["google", provider]]),
              }),
            ).toBe(available);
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
