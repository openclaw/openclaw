import { describe, expect, it } from "vitest";
import { formatDoctorRecoveryHint } from "./doctor-maintenance-exit.js";

describe("formatDoctorRecoveryHint", () => {
  const baseEnv = {
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_CONTAINER_HINT: undefined,
  };

  it.each([
    [
      "unselected profile",
      {},
      "then run `openclaw doctor --fix` to finish and verify repairs. After repair succeeds, run `openclaw gateway status --deep`; if still stopped, run `openclaw gateway start`.",
    ],
    [
      "selected default profile",
      { OPENCLAW_PROFILE: "default" },
      "then run `openclaw --profile default doctor --fix` to finish and verify repairs. After repair succeeds, run `openclaw --profile default gateway status --deep`; if still stopped, run `openclaw --profile default gateway start`.",
    ],
    [
      "selected work profile",
      { OPENCLAW_PROFILE: "work" },
      "then run `openclaw --profile work doctor --fix` to finish and verify repairs. After repair succeeds, run `openclaw --profile work gateway status --deep`; if still stopped, run `openclaw --profile work gateway start`.",
    ],
    [
      "container hint",
      { OPENCLAW_CONTAINER_HINT: "demo" },
      "then run `openclaw --container demo doctor --fix` to finish and verify repairs. After repair succeeds, run `openclaw --container demo gateway status --deep`; if still stopped, run `openclaw --container demo gateway start`.",
    ],
  ])("keeps the CLI context (%s)", (_label, extraEnv, expected) => {
    expect(formatDoctorRecoveryHint({ ...baseEnv, ...extraEnv })).toContain(expected);
  });
});
