import { describe, expect, it } from "vitest";
import { resolveFallbackCandidateRun } from "./agent-runner-auth-profile.js";
import type { FollowupRun } from "./queue.js";

const baseRun = () =>
  ({ provider: "anthropic", model: "claude-opus-5-5", config: {} }) as FollowupRun["run"];

describe("resolveFallbackCandidateRun", () => {
  it("runs an explicit @profile candidate as its own account on its own route", () => {
    const candidate = resolveFallbackCandidateRun(
      baseRun(),
      "anthropic",
      "claude-opus-5-5",
      "anthropic:work",
    );
    expect(candidate.authProfileId).toBe("anthropic:work");
    expect(candidate.authProfileIdSource).toBe("user");
    expect(candidate.provider).toBe("anthropic");
    expect(candidate.model).toBe("claude-opus-5-5");
  });

  it("keeps the run unchanged when no account is named and no probe applies", () => {
    const run = baseRun();
    expect(resolveFallbackCandidateRun(run, "anthropic", "claude-opus-5-5")).toBe(run);
  });
});
