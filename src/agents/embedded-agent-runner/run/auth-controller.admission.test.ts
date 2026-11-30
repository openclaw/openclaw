// Coverage for the cooldown reason the admission check surfaces to its caller.
import { describe, expect, it, vi } from "vitest";
import { createAuthProfileUsageStore } from "../../auth-profiles/credential-fixtures.test-support.js";
import { createEmbeddedAuthProfileAdmission } from "./auth-controller.js";

const until = Date.now() + 60_000;
const log = { warn: vi.fn() };

describe("createEmbeddedAuthProfileAdmission", () => {
  it("surfaces why every prepared profile is unavailable", () => {
    // Regression for #206434: a plugin-harness run that exhausts its prepared profiles
    // used to throw with no reason attached, even though this cooldown reason was already
    // known, so a recognizable rate-limit cooldown settled on "unknown" in the cron notice.
    const authStore = createAuthProfileUsageStore({
      "openai:default": { cooldownUntil: until, cooldownReason: "rate_limit" },
    });
    const { unavailableReason } = createEmbeddedAuthProfileAdmission({
      authStore,
      profileCandidates: ["openai:default"],
      modelId: "gpt-5",
      provider: "openai",
      log,
      allowTransientCooldownProbe: false,
    });

    expect(unavailableReason).toBe("rate_limit");
  });

  it("reports no cooldown reason when a candidate is still usable", () => {
    const authStore = createAuthProfileUsageStore({});
    const { unavailableReason } = createEmbeddedAuthProfileAdmission({
      authStore,
      profileCandidates: ["openai:default"],
      modelId: "gpt-5",
      provider: "openai",
      log,
      allowTransientCooldownProbe: false,
    });

    expect(unavailableReason).toBeNull();
  });
});
