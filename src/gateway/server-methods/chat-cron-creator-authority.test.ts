import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  getCronDashboardReadOrigin,
  recordCronDashboardReadOrigin,
} from "../cron-creator-authority-grant.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createGatewayChatCronCreatorAuthority } from "./chat-cron-creator-authority.js";

const authority = (profileId: string, scope = "operator.admin") =>
  createTestOperatorAuthority({ profileId, canonicalIdentity: { profileId }, scopes: [scope] });
const session: SessionEntry = { sessionId: "waited", updatedAt: 1 };

function admit(operatorAuthority = authority("alice"), isReplayedUserTurn = false) {
  const scope = createGatewayChatCronCreatorAuthority({
    operatorAuthority,
    grant: operatorAuthority.grant,
    runId: "sent",
    resolvedSessionKey: "agent:main:dashboard:waited",
    client: createOperatorClient({ profileId: "alice", scopes: ["operator.admin"] }),
    hasExplicitOrigin: false,
    hasRestoredCronContinuation: false,
    isIncognito: false,
    isSystemGenerated: false,
    turnKind: "main",
    isDirectExternalUser: true,
    isReplayedUserTurn,
  });
  return { scope, readmit: scope!.readmit! };
}

it("gives a waiting admin the same access as a fresh message", () => {
  const { scope, readmit } = admit();
  recordCronDashboardReadOrigin(scope!);
  const next = readmit("started", authority("alice"), session)!;
  expect(next).toMatchObject({ runId: "started", managementEntitlement: { source: "operator" } });
  expect(next.personalEditsOnly).toBeUndefined();
  expect(getCronDashboardReadOrigin(next)).toBe("control-ui");
});

it.each([
  ["an admin from the dashboard", true, "control-ui", "operator.admin", "control-ui"],
  ["an admin from a native app", true, "internal", "operator.admin", "control-ui"],
  ["a member from the dashboard", false, "control-ui", "operator.write", "control-ui"],
  ["an admin from elsewhere", false, "internal", "operator.admin", undefined],
  [
    "someone in a native app who lost the admin role",
    true,
    "internal",
    "operator.write",
    undefined,
  ],
] as const)(
  "restores the dashboard origin for %s",
  (_label, automationAdmin, sourceIngress, scope, origin) => {
    const restored = {
      ...authority("alice", scope),
      recoverySnapshot: {
        automationAdmin,
        sourceIngress,
      } as AdmittedRunOperatorAuthority["recoverySnapshot"],
    };
    expect(getCronDashboardReadOrigin(admit(restored, true).scope!)).toBe(origin);
  },
);

it("never pairs one sender's admission with another person", () => {
  const { readmit } = admit();
  expect(readmit("started", authority("bob"), session)).toBeUndefined();
  expect(readmit("started", undefined, session)).toBeUndefined();
});

it.each([
  ["became a child", { spawnedBy: "agent:main:main" }],
  ["became private", { incognito: true }],
  ["became a continuation", { cronRunContinuation: { lifecycleRevision: "one", phase: "ready" } }],
] as const)("removes management when the chat %s while waiting", (_label, changed) => {
  const next = admit().readmit("started", authority("alice"), { ...session, ...changed });
  expect(next?.managementEntitlement).toBeUndefined();
});

it("uses a reduced grant and refuses a missing chat", () => {
  const { readmit } = admit();
  const reduced = readmit("started", authority("alice", "operator.write"), session);
  expect(reduced?.managementEntitlement).toBeUndefined();
  expect(readmit("started", authority("alice"), undefined)).toBeUndefined();
});
