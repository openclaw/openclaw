import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatHeldAgentStoreGuidance } from "./doctor-agent-deletion-held.js";

describe("formatHeldAgentStoreGuidance", () => {
  const target = { agentId: "openclaw", path: "/state/openclaw-agent.sqlite" };
  const cfg: OpenClawConfig = {};
  const baseEnv = {
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_CONTAINER_HINT: undefined,
  };

  it.each([
    ["unselected profile", {}, "Run openclaw doctor --fix to restore its canonical store"],
    [
      "selected default profile",
      { OPENCLAW_PROFILE: "default" },
      "Run openclaw --profile default doctor --fix to restore its canonical store",
    ],
    [
      "selected work profile",
      { OPENCLAW_PROFILE: "work" },
      "Run openclaw --profile work doctor --fix to restore its canonical store",
    ],
    [
      "container hint",
      { OPENCLAW_CONTAINER_HINT: "demo" },
      "Run openclaw --container demo doctor --fix to restore its canonical store",
    ],
  ])("keeps the CLI context (%s) in the reserved-agent guidance", (_label, extraEnv, expected) => {
    const guidance = formatHeldAgentStoreGuidance(target, cfg, { ...baseEnv, ...extraEnv });
    expect(guidance).toContain(expected);
  });

  it.each([
    ["unselected profile", {}, "then run openclaw agents add "],
    [
      "selected default profile",
      { OPENCLAW_PROFILE: "default" },
      "then run openclaw --profile default agents add ",
    ],
  ])(
    "keeps the CLI context (%s) in the non-reserved restore guidance",
    (_label, extraEnv, expected) => {
      const guidance = formatHeldAgentStoreGuidance(
        { agentId: "ops", path: "/state/agents/ops/sessions.sqlite" },
        cfg,
        { ...baseEnv, ...extraEnv },
      );
      expect(guidance).toContain(expected);
    },
  );
});
