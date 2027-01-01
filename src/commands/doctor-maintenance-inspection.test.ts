import { describe, expect, it } from "vitest";
import type { PreManagedServiceStop } from "../cli/update-cli/update-command-service-context-types.js";
import { assertDoctorMaintenanceInspection } from "./doctor-maintenance-inspection.js";

describe("assertDoctorMaintenanceInspection", () => {
  const baseEnv = {
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_CONTAINER_HINT: undefined,
  };

  const foreignInspection = {
    running: false,
    stopped: false,
    inspected: true,
    runtimeInspected: true,
    serviceUpdateVerdict: { kind: "foreign" },
  } as unknown as PreManagedServiceStop;

  const blockedInspection = {
    ...foreignInspection,
    blockMessage: "Gateway ownership is unverified.",
    serviceUpdateVerdict: { kind: "owned" },
  } as unknown as PreManagedServiceStop;

  it.each([
    [
      "unselected profile",
      {},
      "Run openclaw gateway status --deep to find the Gateway installation.",
    ],
    [
      "selected default profile",
      { OPENCLAW_PROFILE: "default" },
      "Run openclaw --profile default gateway status --deep to find the Gateway installation.",
    ],
    [
      "selected work profile",
      { OPENCLAW_PROFILE: "work" },
      "Run openclaw --profile work gateway status --deep to find the Gateway installation.",
    ],
    [
      "container hint",
      { OPENCLAW_CONTAINER_HINT: "demo" },
      "Run openclaw --container demo gateway status --deep to find the Gateway installation.",
    ],
  ])("keeps the CLI context in foreign-service guidance (%s)", (_label, extraEnv, expected) => {
    expect(() =>
      assertDoctorMaintenanceInspection(foreignInspection, { ...baseEnv, ...extraEnv }),
    ).toThrow(expected);
  });

  it.each([
    ["unselected profile", {}, "then run openclaw doctor --fix from an independent shell."],
    [
      "selected default profile",
      { OPENCLAW_PROFILE: "default" },
      "then run openclaw --profile default doctor --fix from an independent shell.",
    ],
  ])("keeps the CLI context in blocked-inspection guidance (%s)", (_label, extraEnv, expected) => {
    expect(() =>
      assertDoctorMaintenanceInspection(blockedInspection, { ...baseEnv, ...extraEnv }),
    ).toThrow(expected);
  });
});
