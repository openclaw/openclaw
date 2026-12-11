import { expect, it, vi } from "vitest";
import * as cliBackends from "../plugins/cli-backends.runtime.js";
import { resolveSessionForkModel } from "./session-fork-run.js";

it.each([
  ["claude-cli", "anthropic", "anthropic:second"],
  ["claude-cli", "other-provider", undefined],
  ["other-cli", "anthropic", undefined],
] as const)(
  "selects the fork profile for %s serving %s",
  (provider, modelProvider, authProfileId) => {
    const backend = {
      id: provider,
      modelProvider,
      pluginId: modelProvider,
      subscriptionAuthDispatch: true,
      config: { command: "test-cli" },
    };
    using _ = vi.spyOn(cliBackends, "resolveRuntimeCliBackends").mockReturnValue([backend]);
    const model = "claude-sonnet-4-6";
    const fork = resolveSessionForkModel({
      cfg: { agents: { defaults: { model: `anthropic/${model}` } } },
      agentId: "main",
      entry: {
        sessionId: "parent",
        updatedAt: 1,
        authProfileOverride: "anthropic:second",
        authProfileOverrideSource: "user",
      },
      turnModel: { provider, model },
    });
    expect(fork.model?.authProfileId).toBe(authProfileId);
  },
);
