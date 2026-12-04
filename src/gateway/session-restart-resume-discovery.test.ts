import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { resolveStartupRestartMarker } from "./session-restart-resume-discovery.js";

const scope = "startup-requester-source";
const runId = "startup-requester-run";
const sessionId = "startup-requester-session";
const operatorSource: QueuedOperatorRecoverySource = {
  kind: "gateway",
  snapshot: {
    profileId: "member",
    scopes: ["operator.read"],
    assignedRole: "reader",
    githubLogin: null,
    grant: null,
    aliasBindingIds: [],
    authPolicy: {
      generation: "",
      grantGeneration: "fixture-generation",
      role: "operator",
      authMethod: "trusted-proxy",
      verifiedIdentity: "member@example.test",
    },
    controlUiAdmin: false,
    localOperator: false,
    sourceIngress: "control-ui",
  },
};
const requester = { runId, sessionId, sourceRunId: runId, operatorSource };
const entry = (
  saved: InternalSessionEntry["lifecycleRestartRequester"] = requester,
): InternalSessionEntry => ({
  sessionId,
  updatedAt: 160,
  startedAt: 150,
  lifecycleRunId: runId,
  activeWriterRunId: runId,
  lifecycleRestartScope: scope,
  lifecycleRestartRequester: saved,
});
const eligibility = {
  parked: undefined,
  skip: undefined,
  windows: [{ startedAt: 100, endedAt: 200 }],
};

beforeEach(() => vi.stubEnv("OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE", scope));
afterEach(() => vi.unstubAllEnvs());

it("retains the exact accepted input or backend requester in a synthesized crash marker", () => {
  expect(resolveStartupRestartMarker(entry(), true, eligibility).marker).toEqual({
    scope,
    sourceRunId: runId,
    operatorSource,
  });
  expect(
    resolveStartupRestartMarker(
      entry({ runId, sessionId, sourceInputId: runId, operatorSource }),
      true,
      eligibility,
    ).marker,
  ).toEqual({ scope, sourceInputId: runId, operatorSource });
  expect(
    resolveStartupRestartMarker(
      entry({ ...requester, sourceInputId: "accepted-input" }),
      true,
      eligibility,
    ).marker,
  ).toEqual({ scope, sourceInputId: "accepted-input", sourceRunId: runId, operatorSource });
  expect(
    resolveStartupRestartMarker(entry(), true, { ...eligibility, parked: "resume" }).marker,
  ).toEqual({ scope, sourceRunId: runId, operatorSource });
});

it.for([
  ["missing", undefined],
  ["another run", { ...requester, runId: "other-run" }],
  ["another session", { ...requester, sessionId: "other-session" }],
] as const)("refuses crash-source substitution when requester identity is %s", ([, saved]) => {
  const selected =
    saved === undefined ? { ...entry(), lifecycleRestartRequester: undefined } : entry(saved);
  expect(resolveStartupRestartMarker(selected, true, eligibility).marker).toEqual({
    scope,
    sourceRunId: runId,
    operatorSource: { kind: "unavailable", reason: "no-source" },
  });
});

it("keeps explicit system custody source-less without changing an existing legacy marker", () => {
  const marker = resolveStartupRestartMarker(
    entry({ runId, sessionId, sourceRunId: runId, operatorSource: null }),
    true,
    eligibility,
  ).marker;
  expect(marker?.sourceRunId).toBe(runId);
  expect(marker?.operatorSource).toBeNull();
  const legacy = { scope, sourceRunId: "legacy-run" };
  expect(
    resolveStartupRestartMarker({ ...entry(), resumeAfterRestart: legacy }, true, eligibility)
      .marker,
  ).toEqual(legacy);
});

it("requires the existing crash-window, run, and restart-scope eligibility", () => {
  expect(
    resolveStartupRestartMarker(entry(), true, { ...eligibility, windows: [] }).marker,
  ).toBeUndefined();
  expect(resolveStartupRestartMarker(entry(), false, eligibility).marker).toBeUndefined();
  expect(
    resolveStartupRestartMarker(
      { ...entry(), lifecycleRestartScope: "ended-scope" },
      true,
      eligibility,
    ),
  ).toMatchObject({ stale: true, marker: undefined });
});

it("preserves only an eligible explicit legacy cycle's source-less policy", () => {
  const legacy: InternalSessionEntry = {
    sessionId,
    updatedAt: performance.timeOrigin - 60 * 60 * 1000,
    status: "interrupted",
    abortedLastRun: true,
    mainRestartRecovery: { cycleId: "legacy-cycle" },
    lifecycleRestartScope: scope,
  };
  const legacyEligibility = { ...eligibility, windows: [] };
  expect(resolveStartupRestartMarker(legacy, true, legacyEligibility).marker).toEqual({ scope });

  for (const patch of [
    { mainRestartRecovery: undefined },
    { updatedAt: performance.timeOrigin - 7 * 60 * 60 * 1000 },
    { updatedAt: performance.timeOrigin + 1 },
    { abortedLastRun: false },
    { status: "done" as const },
    { lifecycleRestartScope: "ended-scope" },
  ]) {
    expect(
      resolveStartupRestartMarker({ ...legacy, ...patch }, true, legacyEligibility).marker,
    ).toBeUndefined();
  }

  const withRequester = { ...legacy, lastRunId: runId, lifecycleRestartRequester: requester };
  expect(resolveStartupRestartMarker(withRequester, true, legacyEligibility).marker).toEqual({
    scope,
    sourceRunId: runId,
    operatorSource,
  });
  expect(
    resolveStartupRestartMarker(
      { ...withRequester, lifecycleRestartRequester: { ...requester, operatorSource: null } },
      true,
      legacyEligibility,
    ).marker,
  ).toEqual({ scope, sourceRunId: runId, operatorSource: null });
  expect(resolveStartupRestartMarker(withRequester, false, legacyEligibility).marker).toEqual({
    scope,
    operatorSource: { kind: "unavailable", reason: "no-source" },
  });
  const refused: QueuedOperatorRecoverySource = { kind: "unavailable", reason: "no-source" };
  expect(
    resolveStartupRestartMarker(legacy, true, { ...legacyEligibility, yieldedSource: refused })
      .marker,
  ).toEqual({ scope, operatorSource: refused });
  expect(
    resolveStartupRestartMarker(
      { ...legacy, resumeAfterRestart: { scope, operatorSource: refused } },
      true,
      legacyEligibility,
    ).marker,
  ).toEqual({ scope, operatorSource: refused });
});
