import fs from "node:fs/promises";
import path from "node:path";
import {
  createRuntimeEnv,
  createTestWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  acquireTestPortBlock,
  jsonResponse,
  requestUrl,
  withStateDirEnv,
} from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import { upsertAuthProfileAsync } from "../../agents/auth-profiles/profiles.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../../agents/auth-profiles/store-runtime.js";
import { writeFixtureJson } from "../../cli/cli-fixtures.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createTestModelDefinition } from "../test-runtime-config-helpers.js";
import { runModelsAuthLoginFlowCore } from "./auth.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function stubXaiDeviceCodeFetch(tokens: () => object, catalog?: object) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const pathname = new URL(requestUrl(input)).pathname;
      switch (pathname) {
        case "/.well-known/openid-configuration":
          return jsonResponse({
            device_authorization_endpoint: "https://auth.x.ai/oauth2/device/code",
            token_endpoint: "https://auth.x.ai/oauth2/token",
          });
        case "/oauth2/device/code":
          return jsonResponse({
            device_code: "fixture-device",
            user_code: "FIXTURE",
            verification_uri: "https://auth.x.ai/device",
            expires_in: 600,
            interval: 1,
          });
        case "/oauth2/token":
          return jsonResponse(tokens());
        case "/v1/models":
          if (catalog) {
            return jsonResponse(catalog);
          }
      }
      throw new Error(`Unexpected xAI fixture request: ${pathname}`);
    }),
  );
}

it("removes copied xAI thinking fields from disk through runModelsAuthLoginFlowCore", async () => {
  const gatewayPort = await acquireTestPortBlock({ offsets: [0] });
  onTestFinished(() => gatewayPort.release());
  await withStateDirEnv("xai-login-config-", async ({ stateDir }) => {
    const configPath = path.join(stateDir, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const model = createTestModelDefinition("grok-4.6", {
      name: "Grok fixture",
      reasoning: true,
      contextWindow: 131072,
      maxTokens: 512,
      thinkingLevelMap: { xhigh: null },
      compat: { supportedReasoningEfforts: ["low", "high"] },
    });
    const other = {
      ...model,
      id: "custom-model",
      name: "Operator model",
      thinkingLevelMap: { xhigh: "high" },
    };
    await writeFixtureJson(configPath, {
      gateway: { mode: "local", port: gatewayPort.port },
      plugins: { allow: ["xai"] },
      agents: {
        defaults: { model: "xai/grok-4.6", workspace: path.join(stateDir, "workspace") },
      },
      models: {
        providers: {
          xai: {
            api: "openai-responses",
            auth: "oauth",
            baseUrl: "https://cli-chat-proxy.grok.com/v1",
            models: [model],
          },
          custom: {
            api: "openai-responses",
            baseUrl: "https://custom.example.invalid/v1",
            models: [other],
          },
        },
      },
    });
    const payload = Buffer.from(
      JSON.stringify({ sub: "fixture-account", exp: Math.floor(Date.now() / 1000) + 86400 }),
    ).toString("base64url");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = requestUrl(input);
        if (url.includes("/.well-known/")) {
          return jsonResponse({
            device_authorization_endpoint: "https://auth.x.ai/oauth2/device/code",
            token_endpoint: "https://auth.x.ai/oauth2/token",
          });
        }
        if (url.endsWith("/device/code")) {
          return jsonResponse({
            device_code: "fixture-device",
            user_code: "FIXTURE",
            verification_uri: "https://auth.x.ai/device",
            expires_in: 600,
            interval: 1,
          });
        }
        if (url.endsWith("/token")) {
          return jsonResponse({
            access_token: `eyJhbGciOiJub25lIn0.${payload}.signature`,
            refresh_token: "fixture-refresh",
            expires_in: 86400,
          });
        }
        if (url.endsWith("/models")) {
          return jsonResponse({
            data: [
              {
                id: model.id,
                api_backend: "responses",
                supports_reasoning_effort: true,
                reasoning_efforts: ["low", "high", "xhigh"],
              },
            ],
          });
        }
        throw new Error(`Unexpected xAI login request: ${url}`);
      }),
    );
    const result = await runModelsAuthLoginFlowCore({
      provider: "xai",
      method: "oauth",
      agent: "main",
      runtime: createRuntimeEnv(),
      prompter: createTestWizardPrompter(),
      openUrl: async () => {},
    });
    expect(result.providerId).toBe("xai");
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    const row = saved.models.providers.xai.models.find(
      (candidate: { id: string }) => candidate.id === model.id,
    );
    expect(row.reasoning).toBe(true);
    expect(row).not.toHaveProperty("thinkingLevelMap");
    expect(row.compat ?? {}).not.toHaveProperty("supportedReasoningEfforts");
    expect(saved.models.providers.custom.models).toEqual([other]);
  });
});

it.each(["xai", "x-ai"])(
  "a subscription sign-in beside a saved %s API key is selectable without an auth order",
  async (keyProvider) => {
    const gatewayPort = await acquireTestPortBlock({ offsets: [0] });
    onTestFinished(() => gatewayPort.release());
    await withStateDirEnv("xai-login-order-", async ({ stateDir }) => {
      const configPath = path.join(stateDir, "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      await writeFixtureJson(configPath, {
        gateway: { mode: "local", port: gatewayPort.port },
        plugins: { allow: ["xai"] },
        agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
        auth: { profiles: { "xai:manual": { provider: keyProvider, mode: "api_key" } } },
      });
      await upsertAuthProfileAsync({
        profileId: "xai:manual",
        credential: { type: "api_key", provider: "xai", key: "fixture-key" },
      });
      stubXaiDeviceCodeFetch(() => ({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        expires_in: 86400,
      }));

      const result = await runModelsAuthLoginFlowCore({
        provider: "xai",
        method: "oauth",
        agent: "main",
        credentialOnly: true,
        runtime: createRuntimeEnv(),
        prompter: createTestWizardPrompter(),
        openUrl: async () => {},
      });

      const profileId = result.profiles[0]?.profileId ?? "";
      const agentDir = path.join(stateDir, "agents", "main", "agent");
      expect(loadPersistedAuthProfileStore(agentDir)?.order).toBeUndefined();
      const saved: OpenClawConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
      expect(saved.auth).toEqual({
        profiles: {
          "xai:manual": { provider: keyProvider, mode: "api_key" },
          [profileId]: { provider: "xai", mode: "oauth" },
        },
      });
      const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
      expect(resolveAuthProfileOrder({ cfg: saved, store, provider: "xai" })).toEqual([
        profileId,
        "xai:manual",
      ]);
    });
  },
);
