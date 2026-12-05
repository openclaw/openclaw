import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { AgentHarnessPreflightError } from "./errors.js";
import { registerAgentHarness } from "./registry.js";
import { resolveAgentHarnessSelectionDecision } from "./selection-decision.js";

let registrySnapshot: ReturnType<typeof captureActivePluginRegistrySnapshot>;

beforeEach(() => {
  registrySnapshot = captureActivePluginRegistrySnapshot();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

afterEach(() => restoreActivePluginRegistrySnapshot(registrySnapshot));

describe("resolveAgentHarnessSelectionDecision", () => {
  it("throws AgentHarnessPreflightError with public userMessage when explicit harness supports() rejects with userMessage", () => {
    const userMessage =
      "OpenCode is disabled. Enable it in Models settings or choose another model.";
    registerAgentHarness(
      {
        id: "acp-opencode",
        label: "OpenCode",
        supports: () => ({
          supported: false,
          reason: "OpenCode is disabled in Models settings.",
          userMessage,
        }),
        runAttempt: () => Promise.reject(new Error("Selection proof does not execute inference")),
      },
      { pluginId: "acpx" },
    );

    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: { primary: "acp-opencode/opencode/big-pickle" },
          models: { "acp-opencode/opencode/big-pickle": {} },
        },
      },
    };

    let thrown: unknown;
    try {
      resolveAgentHarnessSelectionDecision({
        provider: "acp-opencode",
        modelId: "opencode/big-pickle",
        agentHarnessRuntimeOverride: "acp-opencode",
        config,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AgentHarnessPreflightError);
    expect(thrown).toMatchObject({
      name: "AgentHarnessPreflightError",
      scope: "harness",
      userMessage,
      message:
        'Requested agent harness "acp-opencode" does not support acp-opencode/opencode/big-pickle (OpenCode is disabled in Models settings.).',
    });
  });
});
