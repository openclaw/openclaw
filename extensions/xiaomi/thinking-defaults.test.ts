import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import xiaomiPlugin from "./index.js";

vi.mock("./model-profiles/mimo-2-6-pro.generated.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-profiles/mimo-2-6-pro.generated.js")>()),
  XIAOMI_MIMO_2_6_PRO_DEFAULT_THINKING_LEVELS: new Map([["mimo-v2.6-pro", "max"]] as const),
}));

it.each([
  { agentRuntime: "openclaw", api: "openai-completions", requestedDefaultLevel: "low" },
  { agentRuntime: "fixture-native", api: "openai-completions" },
  { agentRuntime: "openclaw", api: "openai-responses" },
  { agentRuntime: undefined, api: undefined },
])("uses the generated default for MiMo on $agentRuntime / $api", async (route) => {
  const { providers } = await registerProviderPlugin({
    plugin: xiaomiPlugin,
    id: "xiaomi",
    name: "Xiaomi Provider",
  });
  for (const provider of ["xiaomi", "xiaomi-token-plan"]) {
    const owner = requireRegisteredProvider(providers, provider);
    const profile = owner.resolveThinkingProfile?.({
      provider,
      modelId: "mimo-v2.6-pro",
      agentRuntime: route.agentRuntime,
      api: route.api,
      modelProfileDefaultThinkingLevel: "low",
    });
    expect(profile?.defaultLevel).toBe("max");
    expect(profile?.requestedDefaultLevel).toBe(route.requestedDefaultLevel);
  }
});
