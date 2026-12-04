import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context, Model } from "openclaw/plugin-sdk/llm";
import type {
  OpenClawPluginApi,
  ProviderReplaySessionEntry,
  ProviderSanitizeReplayHistoryContextV2,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { createCapturedThinkingConfigStream } from "openclaw/plugin-sdk/provider-test-contracts";
import { createFixtureLifetime } from "openclaw/plugin-sdk/test-env";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, onTestFinished } from "vitest";
import { buildGoogleGeminiCliProvider } from "./gemini-cli-provider.js";
import googleProviderDiscovery from "./provider-discovery.js";
import { buildGoogleProvider } from "./provider-registration.js";

const googleProviderPlugin = {
  register(api: OpenClawPluginApi) {
    api.registerProvider(buildGoogleProvider());
    api.registerProvider(buildGoogleGeminiCliProvider());
  },
};

function registerGoogleProviders() {
  return registerProviderPlugin({
    plugin: googleProviderPlugin,
    id: "google",
    name: "Google Provider",
  });
}

const adc = JSON.stringify({
  type: "authorized_user",
  client_id: "fixture-client",
  client_secret: "fixture-secret",
  refresh_token: "fixture-refresh",
});

describe("google provider plugin hooks", () => {
  it("owns replay policy for the direct Gemini provider", async () => {
    const { providers } = await registerGoogleProviders();
    const provider = requireRegisteredProvider(providers, "google");
    const customEntries: ProviderReplaySessionEntry[] = [];

    expect(
      provider.buildReplayPolicy?.({
        provider: "google",
        modelApi: "google-generative-ai",
        modelId: "gemini-3.1-pro-preview",
      } as never),
    ).toEqual({
      sanitizeMode: "full",
      appendOnlyRuntimeContext: false,
      sanitizeToolCallIds: true,
      toolCallIdMode: "strict",
      sanitizeThoughtSignatures: {
        allowBase64Only: true,
        includeCamelCase: true,
      },
      repairToolUseResultPairing: true,
      applyAssistantFirstOrderingFix: true,
      validateGeminiTurns: true,
      validateAnthropicTurns: false,
      allowSyntheticToolResults: true,
    });

    const assistantMessage = makeAgentAssistantMessage({
      api: "google-generative-ai",
      provider: "google",
      model: "gemini-3.1-pro-preview",
      content: [{ type: "text", text: "hello" }],
    });
    const sanitized = await Promise.resolve(
      provider.sanitizeReplayHistoryAsync?.({
        provider: "google",
        modelApi: "google-generative-ai",
        modelId: "gemini-3.1-pro-preview",
        sessionId: "session-1",
        messages: [structuredClone(assistantMessage)],
        sessionState: {
          getCustomEntries: () => customEntries,
          appendCustomEntry: () => {
            throw new Error("legacy persistence used");
          },
          appendCustomEntryAsync: async (customType: string, data: unknown) => {
            customEntries.push({ customType, data });
            return "bootstrap";
          },
        },
      } satisfies ProviderSanitizeReplayHistoryContextV2),
    );

    const bootstrapMessage = sanitized?.[0] as
      | { role?: string; content?: unknown; timestamp?: unknown }
      | undefined;
    expect(bootstrapMessage?.role).toBe("user");
    expect(bootstrapMessage?.content).toBe("(session bootstrap)");
    expect(typeof bootstrapMessage?.timestamp).toBe("number");
    expect(sanitized?.[1]).toEqual(assistantMessage);
    expect(customEntries).toHaveLength(1);
    expect(customEntries[0]?.customType).toBe("google-turn-ordering-bootstrap");
  });

  it.each([
    ["google", "google-generative-ai", "gemini-3.1-pro-preview", "native"],
    ["google", undefined, "gemini-3.1-pro-preview", "native"],
    ["google-gemini-cli", "google-gemini-cli", "gemini-2.5-pro", "tagged"],
    ["google-antigravity", "openai-completions", "gemini-3-pro-low", "tagged"],
    ["google-vertex", "google-vertex", "gemini-3.1-pro-preview", "native"],
    ["google-vertex", undefined, "gemini-3.1-pro-preview", "native"],
    ["google-interactions", "google-interactions", "gemini-3.8-flash", "native"],
  ] as const)(
    "resolves reasoning mode for %s with API %s",
    async (providerId, modelApi, modelId, expected) => {
      const { providers } = await registerGoogleProviders();
      const provider = requireRegisteredProvider(providers, providerId);
      expect(
        provider.resolveReasoningOutputMode?.({
          provider: providerId,
          ...(modelApi === undefined ? {} : { modelApi }),
          modelId,
        } as never),
      ).toBe(expected);
    },
  );

  it("keeps the Gemini CLI runtime without OpenClaw-owned OAuth surfaces", async () => {
    const { providers } = await registerGoogleProviders();
    const cliProvider = requireRegisteredProvider(providers, "google-gemini-cli");

    expect(cliProvider.label).toBe("Gemini CLI runtime");
    expect(cliProvider.auth).toEqual([]);
    expect(cliProvider.envVars).toEqual([]);
    expect(cliProvider.wizard).toBeUndefined();
    expect(cliProvider.refreshOAuth).toBeUndefined();
    expect(cliProvider.resolveUsageAuth).toBeUndefined();
    expect(cliProvider.fetchUsageSnapshot).toBeUndefined();
  });

  it("resolves Google Vertex ADC auth evidence to the config marker", () => {
    const lifetime = createFixtureLifetime();
    // Join the whole body before removing ADC inputs, including after a test timeout.
    onTestFinished(() => lifetime.cleanup());
    return lifetime.run(async () => {
      const tempDir = lifetime.createTempDir("openclaw-google-vertex-config-key-");
      const credentialsPath = path.join(tempDir, "application_default_credentials.json");
      await writeFile(credentialsPath, adc, "utf8");
      const { providers } = await registerGoogleProviders();
      const provider = requireRegisteredProvider(providers, "google-vertex");

      expect(
        provider.resolveConfigApiKey?.({
          provider: "google-vertex",
          env: {
            GOOGLE_APPLICATION_CREDENTIALS: credentialsPath,
            GOOGLE_CLOUD_PROJECT: "vertex-project",
            GOOGLE_CLOUD_LOCATION: "global",
          },
        }),
      ).toBe("gcp-vertex-credentials");
      expect(
        provider.resolveConfigApiKey?.({
          provider: "google-vertex",
          env: {
            GOOGLE_APPLICATION_CREDENTIALS: credentialsPath,
            GOOGLE_CLOUD_PROJECT: "",
            GCLOUD_PROJECT: "vertex-project",
            GOOGLE_CLOUD_LOCATION: "global",
          },
        }),
      ).toBe("gcp-vertex-credentials");
      expect(
        googleProviderDiscovery.resolveConfigApiKey?.({
          provider: "google-vertex",
          env: {
            GOOGLE_APPLICATION_CREDENTIALS: credentialsPath,
            GOOGLE_CLOUD_PROJECT: "vertex-project",
            GOOGLE_CLOUD_LOCATION: "global",
          },
        }),
      ).toBe("gcp-vertex-credentials");
    });
  });

  it("prefers relocated Google Cloud SDK ADC over the home fallback", () => {
    const lifetime = createFixtureLifetime();
    // Join the whole body before removing ADC inputs, including after a test timeout.
    onTestFinished(() => lifetime.cleanup());
    return lifetime.run(async () => {
      const tempDir = lifetime.createTempDir("openclaw-google-vertex-cloud-sdk-");
      const cloudSdkDir = path.join(tempDir, "cloud-sdk");
      const homeCredentialsDir = path.join(tempDir, "home", ".config", "gcloud");
      await Promise.all([
        lifetime.track(mkdir(cloudSdkDir, { recursive: true })),
        lifetime.track(mkdir(homeCredentialsDir, { recursive: true })),
      ]);
      const relocatedCredentialsPath = path.join(
        cloudSdkDir,
        "application_default_credentials.json",
      );
      const homeCredentialsPath = path.join(
        homeCredentialsDir,
        "application_default_credentials.json",
      );
      await Promise.all([
        lifetime.track(writeFile(relocatedCredentialsPath, adc, "utf8")),
        lifetime.track(
          writeFile(homeCredentialsPath, JSON.stringify({ type: "unsupported" }), "utf8"),
        ),
      ]);
      const { providers } = await registerGoogleProviders();
      const provider = requireRegisteredProvider(providers, "google-vertex");
      const env = {
        CLOUDSDK_CONFIG: cloudSdkDir,
        HOME: path.join(tempDir, "home"),
        GOOGLE_CLOUD_PROJECT: "fixture-project",
        GOOGLE_CLOUD_LOCATION: "global",
      };

      expect(provider.resolveConfigApiKey?.({ provider: "google-vertex", env })).toBe(
        "gcp-vertex-credentials",
      );
      expect(
        googleProviderDiscovery.resolveConfigApiKey?.({ provider: "google-vertex", env }),
      ).toBe("gcp-vertex-credentials");
      expect(
        provider.resolveConfigApiKey?.({
          provider: "google-vertex",
          env: { ...env, GOOGLE_APPLICATION_CREDENTIALS: homeCredentialsPath },
        }),
      ).toBeUndefined();

      await writeFile(homeCredentialsPath, adc, "utf8");
      const missingRelocatedCredentialsEnv = {
        ...env,
        CLOUDSDK_CONFIG: path.join(tempDir, "missing-cloud-sdk"),
      };
      expect(
        provider.resolveConfigApiKey?.({
          provider: "google-vertex",
          env: missingRelocatedCredentialsEnv,
        }),
      ).toBeUndefined();
      expect(
        googleProviderDiscovery.resolveConfigApiKey?.({
          provider: "google-vertex",
          env: missingRelocatedCredentialsEnv,
        }),
      ).toBeUndefined();
    });
  });

  it("owns Gemini tool schema normalization for direct and CLI providers", async () => {
    const { providers } = await registerGoogleProviders();
    const cases = [
      {
        providerId: "google",
        modelApi: "google-generative-ai",
        preservesAdditionalProperties: true,
      },
      {
        providerId: "google-gemini-cli",
        modelApi: "google-gemini-cli",
        preservesAdditionalProperties: false,
      },
    ] as const;

    for (const { providerId, modelApi, preservesAdditionalProperties } of cases) {
      const provider = requireRegisteredProvider(providers, providerId);
      const [writeTool, dispatchTool] =
        provider.normalizeToolSchemas?.({
          provider: providerId,
          modelApi,
          tools: [
            {
              name: "write_file",
              description: "Write a file",
              parameters: {
                type: "object",
                additionalProperties: false,
                properties: {
                  path: { type: "string", pattern: "^src/" },
                },
              },
            },
            {
              name: "dispatch_action",
              description: "Run a deferred tool",
              parameters: {
                type: "object",
                required: ["id"],
                properties: {
                  id: { type: "string" },
                  args: {
                    type: "object",
                    patternProperties: { "^.*$": {} },
                    description: "Tool input.",
                  },
                },
              },
            },
          ],
        } as never) ?? [];

      expect(writeTool).toEqual({
        name: "write_file",
        description: "Write a file",
        parameters: {
          type: "object",
          ...(preservesAdditionalProperties ? { additionalProperties: false } : {}),
          properties: {
            path: { type: "string" },
          },
        },
      });
      expect(
        (writeTool?.parameters as { properties?: { path?: Record<string, unknown> } })?.properties
          ?.path,
      ).not.toHaveProperty("pattern");
      expect(dispatchTool).toEqual({
        name: "dispatch_action",
        description: "Run a deferred tool",
        parameters: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            args: {
              type: "object",
              description: "Tool input.",
              ...(preservesAdditionalProperties ? { additionalProperties: true } : {}),
            },
          },
        },
      });
      expect(
        provider.inspectToolSchemas?.({
          provider: providerId,
          modelApi,
          tools: [writeTool, dispatchTool],
        } as never),
      ).toEqual([]);
    }
  });

  it("wires google-thinking stream hooks for direct and Gemini CLI providers", async () => {
    const { providers } = await registerGoogleProviders();
    const googleProvider = requireRegisteredProvider(providers, "google");
    const cliProvider = requireRegisteredProvider(providers, "google-gemini-cli");
    const runCase = (provider: typeof googleProvider, providerId: string) => {
      const capturedStream = createCapturedThinkingConfigStream();
      const wrapped = provider.wrapStreamFn?.({
        provider: providerId,
        modelId: "gemini-3.1-pro-preview",
        thinkingLevel: "high",
        streamFn: capturedStream.streamFn,
      } as never);

      void wrapped?.(
        {
          api: "google-generative-ai",
          provider: providerId,
          id: "gemini-3.1-pro-preview",
        } as Model<"google-generative-ai">,
        { messages: [] } as Context,
        {},
      );

      const capturedPayload = capturedStream.getCapturedPayload();
      expect(capturedPayload).toEqual({
        config: {
          thinkingConfig: {
            thinkingLevel: "HIGH",
          },
        },
      });
    };

    runCase(googleProvider, "google");
    runCase(cliProvider, "google-gemini-cli");
  });

  it("wires Vertex transport before request-time metadata ADC detection", async () => {
    const { providers } = await registerGoogleProviders();
    const provider = requireRegisteredProvider(providers, "google");

    expect(
      provider.createStreamFn?.({
        model: {
          api: "google-vertex",
          provider: "google",
          id: "gemini-2.5-pro",
        },
      } as never),
    ).toEqual(expect.any(Function));
  });

  it("advertises adaptive thinking for Gemini dynamic thinking", async () => {
    const { providers } = await registerGoogleProviders();
    const provider = requireRegisteredProvider(providers, "google");
    if (!provider.resolveThinkingProfile) {
      throw new Error("expected Google provider thinking profile resolver");
    }
    const resolveThinkingProfile = provider.resolveThinkingProfile;
    const levels = (ids: string[]) => ids.map((id) => ({ id }));
    const gemini3Profile = resolveThinkingProfile({
      provider: "google",
      modelId: "gemini-3.1-pro-preview",
    } as never);
    const gemini25Profile = resolveThinkingProfile({
      provider: "google",
      modelId: "gemini-2.5-flash",
    } as never);

    expect(gemini3Profile?.levels).toEqual(levels(["off", "low", "medium", "adaptive", "high"]));
    expect(gemini25Profile?.levels).toEqual(
      levels(["off", "minimal", "low", "medium", "adaptive", "high"]),
    );
  });
});
