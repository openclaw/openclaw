import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatInvalidConfigRecoveryHint,
  formatUnparseableConfigNextSteps,
} from "./config-recovery-hints.js";

describe("config recovery hints", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["unselected profile", undefined, 'Run "openclaw doctor --fix" to repair, then retry.'],
    [
      "selected default profile",
      "default",
      'Run "openclaw --profile default doctor --fix" to repair, then retry.',
    ],
    [
      "selected work profile",
      "work",
      'Run "openclaw --profile work doctor --fix" to repair, then retry.',
    ],
    [
      "container hint",
      undefined,
      'Run "openclaw --container demo doctor --fix" to repair, then retry.',
      "demo",
    ],
  ])(
    "keeps the CLI context in formatInvalidConfigRecoveryHint (%s)",
    (_label, profile, expected, containerHint) => {
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", containerHint);
      expect(formatInvalidConfigRecoveryHint()).toContain(expected);
    },
  );

  it.each([
    [
      "unselected profile",
      undefined,
      "Run `openclaw config validate` to check the result. To start over, move the config file aside and run openclaw onboard.",
    ],
    [
      "selected default profile",
      "default",
      "Run `openclaw --profile default config validate` to check the result. To start over, move the config file aside and run openclaw --profile default onboard.",
    ],
  ])(
    "keeps the CLI context in formatUnparseableConfigNextSteps (%s)",
    (_label, profile, expected) => {
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      expect(formatUnparseableConfigNextSteps("/state/openclaw.json", true)).toContain(expected);
    },
  );
});
