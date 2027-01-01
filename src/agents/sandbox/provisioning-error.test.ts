import { describe, expect, it } from "vitest";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { POSTGRES_QUERY_CANCELED_ERROR_NAME } from "../../infra/postgres-sync/protocol.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  SqliteWorkerError,
} from "../../infra/sqlite-worker-error.js";
import {
  isSandboxProvisioningError,
  SandboxWorkspaceRecoveryError,
  toSandboxProvisioningError,
} from "./provisioning-error.js";

describe("sandbox provisioning errors", () => {
  it("preserves an existing typed error", () => {
    const error = toSandboxProvisioningError(new Error("missing image"), "docker");

    expect(toSandboxProvisioningError(error, "other")).toBe(error);
  });

  it("recognizes markers beside opaque getters and through cyclic wrappers", () => {
    const error = toSandboxProvisioningError(new Error("backend unavailable"), "docker");
    const wrapper = Object.defineProperty({ errors: [error] }, "cause", {
      get() {
        throw new Error("opaque cause");
      },
    });
    expect(isSandboxProvisioningError(wrapper)).toBe(true);
    const cycle = { error: undefined as unknown, errors: [wrapper] };
    cycle.error = cycle;
    expect(isSandboxProvisioningError(cycle)).toBe(true);
    expect(isSandboxProvisioningError({ errors: [cycle, null] })).toBe(true);
    wrapper.errors.length = 0;
    expect(isSandboxProvisioningError(cycle)).toBe(false);
  });

  it("recognizes serialized markers without inferring them from message text", () => {
    expect(
      isSandboxProvisioningError({
        name: "SandboxProvisioningError",
        code: "sandbox_provisioning",
      }),
    ).toBe(true);
    expect(isSandboxProvisioningError(new Error("sandbox_provisioning"))).toBe(false);
  });

  it("recognizes provisioning failures through wrapper causes", () => {
    const provisioningError = toSandboxProvisioningError(
      new Error("backend unavailable"),
      "docker",
    );
    const wrapped = new Error("agent setup failed", { cause: provisioningError });

    expect(isSandboxProvisioningError(wrapped)).toBe(true);
    expect(isSandboxProvisioningError(new Error("provider failed"))).toBe(false);
  });

  it.each([
    [
      "session_actor_reconciliation",
      new SqliteWorkerError("private database path", "outcome-unknown"),
      true,
    ],
    ["unavailable", new SqliteWorkerError("private database path", "unavailable"), false],
    ["SQLITE_FULL", Object.assign(new Error("private database path"), { code: "ENOSPC" }), false],
    [
      "57014",
      Object.assign(new Error("private database path"), {
        name: POSTGRES_QUERY_CANCELED_ERROR_NAME,
      }),
      false,
    ],
  ])(
    "preserves storage classification %s without exposing the recovery diagnostic",
    (storage, cause, uncertain) => {
      const diagnostic = new Error("sandbox runtime private-id needs recovery", { cause });
      const recovery = new SandboxWorkspaceRecoveryError(diagnostic);
      const failure = toSandboxProvisioningError(recovery, "docker");
      expect(classifyGatewayStorageFailure(failure)).toBe(storage);
      expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(uncertain);
      expect(formatErrorMessageWithCode(failure)).not.toMatch(/private-id|private database path/u);
      expect(recovery.administratorError).toBe(diagnostic);
    },
  );
});
