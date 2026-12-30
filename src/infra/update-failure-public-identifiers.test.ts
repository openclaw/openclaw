import { expect, it } from "vitest";
import {
  preparePublicUpdateFailureIdentifiers,
  projectPublicUpdateFailureIdentifiers,
} from "./update-failure-public-identifiers.js";

await preparePublicUpdateFailureIdentifiers();

it.each(["update-ledger-busy", "source-artifact-ownership"])(
  "preserves the public update outcome %s in report identifiers",
  async (reason) => {
    const fact = { check: reason, code: reason };
    await expect(projectPublicUpdateFailureIdentifiers(fact)).resolves.toEqual(fact);
  },
);

it("preserves the named service runtime check in public refusal reports", async () => {
  const fact = { check: "managed-service-runtime", code: "service-ownership-changed" };
  await expect(projectPublicUpdateFailureIdentifiers(fact)).resolves.toEqual(fact);
});

it("keeps unknown check and reason identifiers private", async () => {
  await expect(
    projectPublicUpdateFailureIdentifiers({ check: "private-check", code: "private-reason" }),
  ).resolves.toEqual({ check: "[redacted-check]", code: "[redacted-code]" });
});

it("preserves runtime staging failures in public reports", async () => {
  const fact = { check: "preflight-runtime-stage", code: "ENOSPC" };
  await expect(projectPublicUpdateFailureIdentifiers(fact)).resolves.toEqual(fact);
});

it("publishes the fixed lease code while redacting the internal class", async () => {
  await expect(
    projectPublicUpdateFailureIdentifiers({ check: "doctor", code: "agent-database-lease-active" }),
  ).resolves.toEqual({ check: "doctor", code: "agent-database-lease-active" });
  const code = "OpenClawAgentDatabaseLeaseActiveError";
  await expect(
    projectPublicUpdateFailureIdentifiers({ check: "doctor", code, errorName: code }),
  ).resolves.toEqual({ check: "doctor", code: "[redacted-error-class]" });
});

it.each([
  { check: "state-schema", code: "step-refused" },
  { check: "sessions", code: "blocked-by-prior-refusal" },
  { check: "media-persistence", code: "blocked-by-prior-refusal" },
  { check: "gateway-restoration", code: "doctor-gateway-rpc-verification-failed" },
  { check: "gateway-stop", code: "stale-gateway-stop-failed" },
])("names the refused repair step $check in public reports", async (fact) => {
  await expect(projectPublicUpdateFailureIdentifiers(fact)).resolves.toEqual(fact);
});

it.each(["plugin:private-plugin:state", "core:managed-worktree:private-id"])(
  "keeps the user-specific repair step %s private",
  async (check) => {
    await expect(
      projectPublicUpdateFailureIdentifiers({ check, code: "step-refused" }),
    ).resolves.toEqual({ check: "[redacted-check]", code: "step-refused" });
  },
);
