import { beforeEach, expect, it, onTestFinished } from "vitest";
import { loadCodexNativeWebSearchTestFixture } from "../extensions/codex/test-api.js";
import { createCopilotAgentHarness } from "../extensions/copilot/test-api.js";
import { registerAgentHarness } from "../src/agents/harness/registry.js";
import { resolveSessionRuntimeOverrideForProvider } from "../src/agents/session-runtime-compat.js";
import { createEmptyPluginRegistry } from "../src/plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../src/plugins/runtime.js";

beforeEach(() => {
  const snapshot = captureActivePluginRegistrySnapshot();
  onTestFinished(() => restoreActivePluginRegistrySnapshot(snapshot));
  setActivePluginRegistry(createEmptyPluginRegistry());
});

it("retains an unlocked Codex selection on OpenAI without an explicit endpoint", async () => {
  const { createCodexAppServerAgentHarness, testCodexAppServerBindingStore } =
    await loadCodexNativeWebSearchTestFixture();
  registerAgentHarness(
    createCodexAppServerAgentHarness({
      bindingStore: testCodexAppServerBindingStore,
      pluginConfig: { appServer: { command: process.execPath } },
    }),
    { ownerPluginId: "codex" },
  );
  const cfg = { agents: { defaults: { model: { primary: "openai/gpt-5.5" } } } };
  const entry = { agentRuntimeOverride: "codex", modelSelectionLocked: false };
  expect(resolveSessionRuntimeOverrideForProvider({ provider: "openai", entry, cfg })).toBe(
    "codex",
  );
  expect(
    resolveSessionRuntimeOverrideForProvider({ provider: "anthropic", entry, cfg }),
  ).toBeUndefined();
});

it("preserves a persisted Copilot BYOK selection only for an unowned provider", () => {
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
