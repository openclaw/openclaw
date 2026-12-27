import { resolveCronDeliveryPlan } from "../delivery-plan.js";
import type { CronDelivery, CronSchedule, CronPayload } from "../types.js";
import type { DispatchCronDeliveryParams } from "./delivery-dispatch-types.js";
import type { DeliveryTargetResolution } from "./delivery-target.js";

const schedules: [CronSchedule, boolean][] = [
  [{ kind: "every", everyMs: 60000 }, true],
  [{ kind: "cron", expr: "0 9 * * *" }, true],
  [{ kind: "at", at: "2030-01-01T09:00:00Z" }, false],
  [{ kind: "on-exit", command: "true" }, false],
  [{ kind: "stream", command: ["watch-source"] }, false],
  [{ kind: "event", source: "mcp-events", options: { name: "changed" } }, false],
];
const payloads: CronPayload[] = [
  { kind: "agentTurn", message: "Report" },
  { kind: "command", argv: ["echo", "report"] },
  { kind: "script", script: "return { notify: 'report' };" },
  { kind: "systemEvent", text: "Report" },
];
export const destinationReplyCases = schedules.flatMap(([schedule, recurring]) =>
  payloads.map((payload) => ({
    schedule,
    payload,
    holds: recurring && payload.kind === "agentTurn",
  })),
);

type SuccessfulDeliveryResolution = Extract<DeliveryTargetResolution, { ok: true }>;

export function makeResolvedDelivery(
  overrides: Partial<SuccessfulDeliveryResolution> = {},
): SuccessfulDeliveryResolution {
  return {
    ok: true,
    channel: "telegram",
    to: "123456",
    accountId: undefined,
    threadId: undefined,
    mode: "explicit",
    sessionRoute: {
      sessionKey: "agent:main:telegram:direct:123456",
      baseSessionKey: "agent:main:telegram:direct:123456",
      peer: { kind: "direct", id: "123456" },
      chatType: "direct",
      from: "telegram:123456",
      to: "123456",
    },
    ...overrides,
  };
}

export function makeBaseParams(overrides: {
  synthesizedText?: string;
  deliveryRequested?: boolean;
  runStartedAt?: number;
  sessionTarget?: string;
  deliveryBestEffort?: boolean;
  spawnOnlyHandoff?: boolean;
  runSessionKey?: string;
  resolvedDeliveryMode?: "explicit" | "implicit";
}): DispatchCronDeliveryParams {
  const resolvedDelivery = makeResolvedDelivery({
    mode: overrides.resolvedDeliveryMode ?? "explicit",
  });
  const delivery: CronDelivery = {
    mode: "announce",
    bestEffort: overrides.deliveryBestEffort,
  };
  const runStartedAt = overrides.runStartedAt ?? Date.now();
  return {
    deliveryAttemptFence: null,
    cfgWithAgentDefaults: {},
    deps: {} as never,
    job: {
      id: "test-job",
      name: "Test Job",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: overrides.sessionTarget ?? "isolated",
      sessionKey:
        overrides.sessionTarget === "current" ? "agent:main:webchat:direct:owner" : undefined,
      deleteAfterRun: false,
      delivery,
      payload: { kind: "agentTurn", message: "hello" },
    } as never,
    agentId: "main",
    agentSessionKey: "agent:main:cron:test-job",
    sourceSessionKey:
      overrides.sessionTarget === "current" ? "agent:main:webchat:direct:owner" : undefined,
    sourceSessionGeneration:
      overrides.sessionTarget === "current"
        ? { sessionId: "source-session-id", lifecycleRevision: "source-lifecycle-revision" }
        : undefined,
    runSessionKey: overrides.runSessionKey ?? "agent:main:cron:test-job",
    sessionId: "test-session-id",
    lifecycleRevision: "test-lifecycle-revision",
    sessionUpdatedAt: 1_000,
    runStartedAt,
    timeoutMs: 30_000,
    resolvedDelivery,
    deliveryPlan: resolveCronDeliveryPlan({ delivery }),
    deliveryRequested: overrides.deliveryRequested ?? true,
    undeliveredRunStatus: "ok",
    skipDelivery: undefined,
    spawnOnlyHandoff: overrides.spawnOnlyHandoff ?? false,
    sourceDeliveryOutcome: {
      visibleDeliveries: [],
      verifiedMessageToolDelivery: false,
      satisfiesSourceDelivery: false,
      unverifiedMessageToolDelivery: false,
    },
    deliveryBestEffort: overrides.deliveryBestEffort ?? false,
    deliveryPayloads: overrides.synthesizedText ? [{ text: overrides.synthesizedText }] : [],
    synthesizedText: overrides.synthesizedText ?? "on it",
    summary: overrides.synthesizedText ?? "on it",
    outputText: overrides.synthesizedText ?? "on it",
    abortSignal: undefined,
    isAborted: () => false,
    abortReason: () => "aborted",
  };
}

type SourceOutcome = DispatchCronDeliveryParams["sourceDeliveryOutcome"];
export function messageToolOutcome(
  targets: SourceOutcome["visibleDeliveries"][number]["target"][],
  verified = true,
): SourceOutcome {
  return {
    visibleDeliveries: targets.map((target) => ({
      via: "message_tool",
      target,
      verifiedTarget: verified,
    })),
    verifiedMessageToolDelivery: verified,
    satisfiesSourceDelivery: verified,
    unverifiedMessageToolDelivery: !verified,
  };
}
