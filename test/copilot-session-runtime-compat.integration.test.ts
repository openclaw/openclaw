import { expect, it, onTestFinished } from "vitest";
import { createCopilotAgentHarness } from "../extensions/copilot/test-api.js";
import { registerAgentHarness } from "../src/agents/harness/registry.js";
import { resolveSessionRuntimeOverrideForProvider } from "../src/agents/session-runtime-compat.js";
import { createEmptyPluginRegistry } from "../src/plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../src/plugins/runtime.js";

it("preserves a persisted Copilot BYOK selection only for an unowned provider", () => {
  const snapshot = captureActivePluginRegistrySnapshot();
  onTestFinished(() => restoreActivePluginRegistrySnapshot(snapshot));
  setActivePluginRegistry(createEmptyPluginRegistry());
  registerAgentHarness(createCopilotAgentHarness(), { ownerPluginId: "copilot" });

  const resolve = (provider: string) =>
    resolveSessionRuntimeOverrideForProvider({
      entry: { agentRuntimeOverride: "copilot" },
      provider,
      cfg: {
        models: {
          providers: {
            [provider]: {
              api: "openai-responses",
              baseUrl: "https://proxy.example/v1",
              models: [],
            },
          },
        },
      },
    });
  expect(resolve("custom-proxy")).toBe("copilot");
  expect(resolve("anthropic")).toBeUndefined();
});
