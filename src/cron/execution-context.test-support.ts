import type { CronStoredJob } from "./types.js";

export function createTestCronOperatorSource(ownerSessionKey: string) {
  return {
    executionRevision: "exec-1",
    source: {
      version: 1,
      agentId: "main",
      sessionKey: ownerSessionKey,
      sessionId: "parent-session",
      lifecycleRevision: "rev-1",
      sourceRunId: "source-run",
      snapshot: {
        profileId: "profile-1",
        scopes: ["operator.admin"],
        assignedRole: null,
        githubLogin: null,
        grant: null,
        aliasBindingIds: [],
        authPolicy: {
          generation: "",
          grantGeneration: "grant-gen",
          role: "operator",
          authMethod: "device-token",
        },
        device: { deviceId: "device-1", key: "a".repeat(64) },
        controlUiAdmin: true,
        localOperator: false,
        sourceIngress: "control-ui",
      },
    },
  } as unknown as NonNullable<CronStoredJob["operatorSource"]>;
}

export function scheduledTestJob(overrides: Partial<CronStoredJob>): CronStoredJob {
  return {
    id: "job-1",
    agentId: "main",
    name: "Scheduled tools",
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "every", everyMs: 60000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "work" },
    delivery: { mode: "none" },
    state: {},
    ...overrides,
  } as CronStoredJob;
}

export async function admitScheduledTestRun(
  stored: CronStoredJob,
  runKey: string,
  toolsAllow: string[],
  resolveGatewayContext?: import("../gateway/server-methods/types.js").GatewayContextResolver,
) {
  const { admitScheduledOccurrence } = await import("./execution-context-admission.js");
  const { prepareCronRunAdmission } = await import("./run-admission.js");
  const { resolveScheduledSenderBit } = await import("./execution-context-registry.js");
  const source = { cfg: {}, agentId: "main", runId: "run-1" };
  const occurrence = await admitScheduledOccurrence({ ...source, job: stored, trigger: "cron" });
  const scheduledExecution = await occurrence.mint({
    ...source,
    runSessionKey: runKey,
    toolsAllow,
  });
  const admission = prepareCronRunAdmission({
    ...source,
    sessionKey: runKey,
    jobId: stored.id,
    deliveryAttemptFence: null,
    scheduledExecution,
    resolveGatewayContext,
  });
  const settle = () => {
    admission.close();
    occurrence.release();
  };
  try {
    const admitted = await admission.preparedRunAdmission.admit("embedded");
    const result = scheduledExecution.result;
    if (result.status !== "ready") {
      throw new Error(`expected a ready context, got ${result.status}`);
    }
    return {
      admitted,
      runKey,
      toolsAllow,
      automationsScope: result.facts.toolPolicy.automations.scope,
      senderIsOwner: resolveScheduledSenderBit(result)?.senderIsOwner,
      settle,
    };
  } catch (error) {
    settle();
    throw error;
  }
}

export function scheduledTestProfile(profileId: string, assertCurrent: () => void) {
  assertCurrent();
  return {
    assertCurrent,
    readCurrentFacts: () => {
      assertCurrent();
      return {
        profileId,
        emails: [],
        assignedRole: null,
        githubLogin: null,
        openclawIdAccountIds: [],
      };
    },
  };
}
