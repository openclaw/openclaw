import { expect, it } from "vitest";
import { resolveSessionForkModel } from "./session-fork-run.js";

it.each([
  ["claude-cli", "anthropic:second"],
  ["other-provider", undefined],
] as const)("selects the fork profile for a reply from %s", (provider, authProfileId) => {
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
});
