import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { retireSessionMcpRuntime } from "../../agents/agent-bundle-mcp-tools.js";
import type { SavedSubscription } from "../../agents/auth-profiles/session-override.js";
import { resolveBundledCliBackendAuthPolicy } from "../../agents/cli-runner/cli-backend-auth-policy.js";
import type { CliDeps } from "../../cli/outbound-send-deps.js";
import { bindSessionMcpStoreOwner } from "../../config/sessions/session-mcp-store-admission.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import type { CronCompletionDeliveryFence } from "../delivery-attempt-fence.js";
import type { transferredCronAuthContext } from "../owner-transfer-account.js";
import type { CronIdleAdmissionWait } from "../service/state.js";
import type {
  CronAgentExecutionPhaseUpdate,
  CronAgentExecutionStarted,
  CronJob,
  CronStoredJob,
} from "../types.js";
import type { CronSessionRowWriter, MutableCronSession } from "./run-session-state.js";
import { logWarn } from "./run.runtime.js";
import type { CronLaneWaitCallback, RunCronAgentTurnResult } from "./run.types.js";

export type RunCronAgentTurnParams = {
  manualRun?: boolean;
  occurrence: import("../scheduled-occurrence.js").ScheduledOccurrence;
  waitForIdle?: CronIdleAdmissionWait;
  assertCurrent?: () => void;
  admissionSource?: import("../../agents/admitted-run-context.js").AdmittedRunContext["admissionSource"];
  cfg: OpenClawConfig;
  cronStorePath?: string;
  deps: CliDeps;
  job: CronStoredJob;
  trigger?: "cron" | "event";
  deliveryAttemptFence: CronCompletionDeliveryFence | null;
  message: string;
  /** Deliver the reply without agent-attached media; only Gateway-managed media such as TTS audio is sent. */
  dropReplyMedia?: true;
  abortSignal?: AbortSignal;
  signal?: AbortSignal;
  onExecutionStarted?: (info?: CronAgentExecutionStarted) => void;
  onExecutionPhase?: (info: CronAgentExecutionPhaseUpdate) => void;
  onPotentialSideEffects?: () => void;
  onSessionAbort?: (reason: Error) => void;
  onLaneWait?: CronLaneWaitCallback;
  providerRunSlot?: import("../service/timer-execution-timeout.js").CronProviderRunSlot;
  sessionKey: string;
  agentId?: string;
  lane?: string;
  executionIdentity?: import("../service/state.js").CronExecutionIdentityAdmission;
  /** Receives each successful run for an automation review, which must call `release`. */
  onRunCompleted?: (run: import("../review/review.js").CronCompletedRun) => void;
};

export type WithRunSession = (
  result: Omit<RunCronAgentTurnResult, "sessionId" | "sessionKey">,
) => RunCronAgentTurnResult;

const sessionAccessorRuntimeLoader = createLazyImportLoader(
  () => import("../../config/sessions/session-accessor.js"),
);
const cronAuthProfileRuntimeLoader = createLazyImportLoader(
  () => import("./run-auth-profile.runtime.js"),
);
async function loadSessionAccessorRuntime() {
  return await sessionAccessorRuntimeLoader.load();
}

export function createCronSessionRowWriter(params: {
  agentId: string;
  agentSessionKey: string;
  assertCurrent?: () => void;
}): CronSessionRowWriter {
  const { agentId, agentSessionKey } = params;
  let baseSessionMaintenanceStarted = false;
  return async ({
    storePath,
    sessionKey,
    operation,
    resetBoundary,
    assertCommitAllowed,
    storeAdmission,
  }) => {
    if (storeAdmission) {
      bindSessionMcpStoreOwner(storeAdmission, undefined);
    }
    let databaseIdentity: string | undefined;
    let databaseBirthtime: string | undefined;
    const publish = (entry: MutableCronSession["sessionEntry"] | null) => {
      if (storeAdmission && entry && databaseIdentity !== undefined) {
        bindSessionMcpStoreOwner(storeAdmission, {
          agentId,
          sessionId: entry.sessionId,
          sessionKey,
          databaseIdentity,
          databaseBirthtime,
        });
      }
      return entry;
    };
    const assertCurrent = () => {
      params.assertCurrent?.();
      assertCommitAllowed?.();
    };
    if (resetBoundary) {
      const [{ applySessionEntryLifecycleMutation }, { projectCronSessionEntry }] =
        await Promise.all([
          loadSessionAccessorRuntime(),
          import("../../config/sessions/session-entry-patch-operation.js"),
        ]);
      let entry = operation.next;
      await applySessionEntryLifecycleMutation({
        activeSessionKey: sessionKey,
        agentId,
        storePath,
        commitGuard: assertCurrent,
        onLifecycleCommitted: storeAdmission
          ? (source) => {
              databaseIdentity = source?.physicalIdentity;
              databaseBirthtime = source?.birthtime;
            }
          : undefined,
        upserts: [
          {
            sessionKey,
            resetBoundary,
            buildEntry: ({ currentEntry }) =>
              (entry = projectCronSessionEntry(operation, currentEntry)),
          },
        ],
        skipMaintenance: true,
      });
      return publish(entry);
    }
    const { applySessionEntryOperation } =
      await import("../../config/sessions/session-accessor.sqlite-entry.js");
    const entry = await applySessionEntryOperation({ storePath, sessionKey, agentId }, operation, {
      fallbackEntry: operation.next,
      replaceEntry: true,
      skipMaintenance: baseSessionMaintenanceStarted || sessionKey !== agentSessionKey,
      workerGuard: { assertCurrent },
      onCommittedSource: storeAdmission
        ? (source) => {
            if (source.agentId === agentId) {
              databaseIdentity = source.databaseIdentity;
              databaseBirthtime = source.databaseBirthtime;
            }
          }
        : undefined,
    });
    if (sessionKey === agentSessionKey) {
      baseSessionMaintenanceStarted = true;
    }
    return publish(entry);
  };
}

export async function resolveCronAuthSelection(params: {
  agentId: string;
  cfg: OpenClawConfig;
  provider: string;
  modelId: string;
  agentRuntime: string;
  configuredProfileId?: string;
  preferredSubscription?: SavedSubscription;
  agentDir: string;
  cronSession: MutableCronSession;
  sessionKey: string;
  isNewSession: boolean;
  transferAuth?: ReturnType<typeof transferredCronAuthContext>;
  approvedProfileId?: string;
}) {
  const nativeAuthProfileIds = resolveBundledCliBackendAuthPolicy(
    params.agentRuntime,
  )?.nativeAuthProfileIds;
  const runtime = await cronAuthProfileRuntimeLoader.load();
  return await runtime.resolveSessionAuthSelection({
    agentId: params.agentId,
    cfg: params.cfg,
    provider: params.provider,
    modelId: params.modelId,
    preferredSubscription: params.preferredSubscription,
    nativeAuthProfileIds,
    agentDir: params.agentDir,
    ...(params.approvedProfileId
      ? { configuredProfileId: params.approvedProfileId, isNewSession: false }
      : {
          ...(params.configuredProfileId
            ? { configuredProfileId: params.configuredProfileId }
            : {}),
          sessionEntry: params.cronSession.sessionEntry,
          sessionStore: params.cronSession.store,
          sessionKey: params.sessionKey,
          storePath: params.cronSession.storePath,
          isNewSession: params.isNewSession,
          ...params.transferAuth,
        }),
  });
}

export async function retireRolledCronSessionMcpRuntime(params: {
  job: CronJob;
  cronSession: MutableCronSession;
}) {
  if (params.job.sessionTarget === "isolated") {
    return;
  }
  const previousSessionId = normalizeOptionalString(params.cronSession.previousSessionId);
  const currentSessionId = normalizeOptionalString(params.cronSession.sessionEntry.sessionId);
  if (!previousSessionId || previousSessionId === currentSessionId) {
    return;
  }
  await retireSessionMcpRuntime({
    sessionId: previousSessionId,
    reason: "cron-session-rollover",
    onError: (error, sessionId) => {
      logWarn(
        `[cron:${params.job.id}] Failed to dispose retired bundle MCP runtime for session ${sessionId}: ${String(error)}`,
      );
    },
  });
}
