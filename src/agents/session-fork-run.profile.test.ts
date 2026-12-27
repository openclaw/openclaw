import { expect, it, vi } from "vitest";
import * as cliBackends from "../plugins/cli-backends.runtime.js";
import { resolveSessionForkModel } from "./session-fork-run.js";

it.each([
  ["anthropic", "anthropic", "auto", "anthropic:second"],
  ["claude-cli", "anthropic", "user", "anthropic:second"],
  ["claude-cli", "anthropic", "user-link", "anthropic:second"],
  ["claude-cli", "anthropic", "auto", undefined],
  ["claude-cli", "other-provider", "user", undefined],
  ["other-cli", "anthropic", "user", undefined],
] as const)(
  "selects the fork profile for %s serving %s (%s selection)",
  (provider, modelProvider, source, authProfileId) => {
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
        authProfileOverrideSource: source,
      },
      turnModel: { provider, model },
    });
    expect(fork.model?.authProfileId).toBe(authProfileId);
    if (authProfileId) {
      expect(fork.model?.authProfileIdSource).toBe(source === "auto" ? "auto" : "user");
    }
  },
);
