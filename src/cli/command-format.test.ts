import { describe, expect, it } from "vitest";
import { rescopeRecoveryCommandsInText } from "./command-format.js";

describe("rescopeRecoveryCommandsInText", () => {
  it.each([
    [
      "no selectors",
      {},
      "Run `openclaw plugins doctor` for repair options.",
      "Run `openclaw plugins doctor` for repair options.",
    ],
    [
      "profile only",
      { OPENCLAW_PROFILE: "work" },
      "Run `openclaw plugins doctor` for repair options.",
      "Run `openclaw --profile work plugins doctor` for repair options.",
    ],
    [
      "container only",
      { OPENCLAW_CONTAINER_HINT: "demo" },
      "Run `openclaw plugins doctor` for repair options.",
      "Run `openclaw --container demo plugins doctor` for repair options.",
    ],
    [
      "container wins over profile",
      { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: "demo" },
      "Run `openclaw plugins doctor` for repair options.",
      "Run `openclaw --container demo plugins doctor` for repair options.",
    ],
    [
      "idempotent for already-scoped profile",
      { OPENCLAW_PROFILE: "work" },
      "Run `openclaw --profile work plugins doctor` for repair options.",
      "Run `openclaw --profile work plugins doctor` for repair options.",
    ],
    [
      "idempotent for already-scoped container",
      { OPENCLAW_CONTAINER_HINT: "demo" },
      "Run `openclaw --container demo plugins doctor` for repair options.",
      "Run `openclaw --container demo plugins doctor` for repair options.",
    ],
    [
      "adds container to profile-scoped command",
      { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: "demo" },
      "Run `openclaw --profile work plugins doctor` for repair options.",
      "Run `openclaw --container demo --profile work plugins doctor` for repair options.",
    ],
    [
      "ignores non-command backtick spans",
      { OPENCLAW_PROFILE: "work" },
      "Review `some config value` then run `openclaw plugins doctor`.",
      "Review `some config value` then run `openclaw --profile work plugins doctor`.",
    ],
    [
      "ignores unsafe container hint",
      { OPENCLAW_CONTAINER_HINT: "demo; rm -rf /" },
      "Run `openclaw plugins doctor` for repair options.",
      "Run `openclaw plugins doctor` for repair options.",
    ],
    [
      "handles npm prefix",
      { OPENCLAW_PROFILE: "work" },
      "Run `npx openclaw plugins doctor` for repair options.",
      "Run `npx openclaw --profile work plugins doctor` for repair options.",
    ],
    ["no command in text", { OPENCLAW_PROFILE: "work" }, "No command here.", "No command here."],
    [
      "multiple commands",
      { OPENCLAW_PROFILE: "work" },
      "Run `openclaw plugins doctor` or `openclaw doctor --fix`.",
      "Run `openclaw --profile work plugins doctor` or `openclaw --profile work doctor --fix`.",
    ],
  ])("%s", (_name, env, input, expected) => {
    expect(rescopeRecoveryCommandsInText(input, env)).toBe(expected);
  });
});
