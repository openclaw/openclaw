import { afterEach, expect, it, vi } from "vitest";
import { providerResolutionError } from "../secrets/resolve-errors.js";
import type { DegradedSecretOwner } from "../secrets/runtime-degraded-state.js";
import {
  logPreparedSecretDegradations,
  logThrownSecretDegradations,
} from "./server-startup-secret-diagnostics.js";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["auth profile migration required", "auth profile migration required", "doctor --fix", ""],
  [
    "auth profile migration required",
    "auth profile migration required",
    "doctor --fix",
    "repair-test",
  ],
  ["secret reference was not found", "secret reference was not found", "secrets reload", ""],
  ["private unknown reason", "secret resolution failed", "secrets reload", ""],
])(
  "reports the remedy for %s in Gateway warnings (%s, %s, %s)",
  (reason, redacted, command, profile) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    const owner: DegradedSecretOwner = {
      ownerKind: "route",
      ownerId: "legacy-agent",
      state: "unavailable",
      degradationState: "cold",
      paths: ["auth-profile-legacy:auth-profiles"],
      refKeys: [],
      reason,
    };
    const retryHint = `openclaw${profile ? ` --profile ${profile}` : ""} ${command}`;
    const warn = vi.fn();

    logPreparedSecretDegradations({ info: vi.fn(), warn }, [owner]);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `[SECRETS_DEGRADED] cold route:legacy-agent: ${redacted}. Retry: ${retryHint}.`,
      expect.objectContaining({ reason: redacted, retryHint }),
    );
  },
);

it.each([
  ["runtime", "secret provider failed", "secrets reload"],
  ["startup-failure", "secret provider failed", "secrets audit"],
  ["startup-failure", "auth profile migration required", "doctor --fix"],
] as const)("reports thrown %s recovery for %s", (context, reason, command) => {
  vi.stubEnv("OPENCLAW_PROFILE", "repair-test");
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
  const error =
    reason === "secret provider failed"
      ? providerResolutionError({
          code: "SECRET_PROVIDER_UNAVAILABLE",
          source: "exec",
          provider: "vault",
          message: "private failure details",
        })
      : new Error("private failure details");
  const warn = vi.fn();
  logThrownSecretDegradations(
    { info: vi.fn(), warn },
    error,
    [
      {
        kind: "gateway",
        id: "ingress-auth",
        reason,
        state: "cold",
        retryHint: "openclaw secrets reload",
      },
    ],
    context,
  );
  const retryHint = `openclaw --profile repair-test ${command}`;
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(`Retry: ${retryHint}.`),
    expect.objectContaining({ reason, retryHint }),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private failure details");
});
