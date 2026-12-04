import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  setRuntimeAuthProfileStoreSnapshot,
} from "../agents/auth-profiles/runtime-snapshots.js";
import {
  createEmptyAgentDiscoveryStores,
  resolveModelAsync,
} from "../agents/embedded-agent-runner/model.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OpenClawPluginApi } from "../plugins/types.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";

const authHint =
  'vLLM requires authentication to be registered as a provider. Set VLLM_API_KEY (any value works) or run "openclaw configure". See: https://docs.openclaw.ai/providers/vllm';
const { default: plugin } = await loadBundledPluginFacade<{
  default: { register(api: OpenClawPluginApi): void };
}>({ pluginId: "vllm", artifactBasename: "index.ts" });
let state: OpenClawTestState;

beforeEach(async () => {
  state = await createOpenClawTestState({ label: "self-hosted-hint" });
  await prepareSharedAuthStoreOwnership(state.env);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  clearRuntimeAuthProfileStoreSnapshots();
  await state.cleanup();
});

describe("self-hosted unknown-model auth hints", () => {
  it.each([
    ["missing", {}, {}, authHint],
    ["blank key", {}, { VLLM_API_KEY: " \n\t" }, authHint],
    ["environment key", {}, { VLLM_API_KEY: "vllm-local" }, undefined],
    [
      "provider entry",
      { models: { providers: { vllm: { baseUrl: "http://127.0.0.1:8000/v1", models: [] } } } },
      {},
      undefined,
    ],
    [
      "configured profile",
      { auth: { profiles: { "vllm:default": { provider: "vllm", mode: "api_key" } } } },
      {},
      undefined,
    ],
  ] satisfies Array<[string, OpenClawConfig, NodeJS.ProcessEnv, string | undefined]>)(
    "preserves the correct advice with %s",
    async (_name, config, env, expected) => {
      const provider = await registerSingleProviderPlugin(plugin);
      expect(
        provider.buildUnknownModelHint?.({
          config,
          env: { ...state.env, VLLM_API_KEY: "", ...env },
          agentDir: state.agentDir(),
          provider: "vllm",
          modelId: "typo",
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ["local", "vllm", "main", undefined],
    ["inherited", "vllm", "secondary", undefined],
    ["unrelated", "ollama", "main", authHint],
  ] as const)(
    "checks the %s prepared auth profile without rereading storage",
    async (_name, profileProvider, agentId, expected) => {
      setRuntimeAuthProfileStoreSnapshot(
        {
          version: 1,
          profiles: {
            "vllm:local": { type: "api_key", provider: profileProvider, key: "vllm-local" },
          },
        },
        state.agentDir(),
      );
      const provider = await registerSingleProviderPlugin(plugin);
      expect(
        provider.buildUnknownModelHint?.({
          config: {},
          env: { ...state.env, VLLM_API_KEY: "" },
          agentDir: state.agentDir(agentId),
          provider: "vllm",
          modelId: "typo",
        }),
      ).toBe(expected);
    },
  );

  it("uses the unchanged refresh advice in the final unknown-model error with an env key", async () => {
    vi.stubEnv("VLLM_API_KEY", "vllm-local");
    const provider = await registerSingleProviderPlugin(plugin);
    const result = await resolveModelAsync(
      "vllm",
      "deepseek-v4-flsh",
      state.agentDir(),
      {},
      {
        ...createEmptyAgentDiscoveryStores(),
        skipAgentDiscovery: true,
        authProfileMode: "api_key",
        runtimeHooks: {
          applyProviderResolvedTransportWithPlugin: () => undefined,
          buildProviderUnknownModelHintWithPlugin: ({ context }) =>
            provider.buildUnknownModelHint?.(context) ?? undefined,
          prepareProviderDynamicModel: async () => undefined,
          runProviderDynamicModel: () => undefined,
          normalizeProviderResolvedModelWithPlugin: () => undefined,
          normalizeProviderTransportWithPlugin: () => undefined,
        },
      },
    );
    expect(result.error).toBe(
      "Unknown model: vllm/deepseek-v4-flsh. Run `openclaw models list --refresh --provider vllm` to inspect this provider's model choices, then retry with a model supported by your account.",
    );
  });
});
