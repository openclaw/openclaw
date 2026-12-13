import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronScheduledToolCallerOrigin } from "../cron/scheduled-tool-policy.js";
import {
  CRON_MANAGEMENT_METHODS,
  createCronCreatorAuthorityRunScope,
  hasCronAuthenticatedRequester,
  isCronModelManagementAllowed,
  mintCronCreatorAuthorityGrant,
  revokeCronCreatorAuthorityRunScope,
} from "../gateway/cron-creator-authority-grant.js";
import type {
  CronAuthenticatedChannelRequester,
  CronCreatorAuthorityCapability,
  CronCreatorAuthorityRunScope,
  CronManagementEntitlement,
} from "../gateway/cron-creator-authority-grant.types.js";
import {
  getAgentRunContext,
  validateAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { AsyncContext } from "../shared/async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "./admitted-run-context.js";
import { requesterCreatorProfileId } from "./requester-origin.js";
import type {
  CronCreatorToolAuthorityMaterialization,
  CronToolOptions,
} from "./tools/cron-tool.types.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type CronCreatorAuthorityResolver = NonNullable<CronToolOptions["resolveCreatorToolAuthority"]>;
type CronCreatorAuthorityMaterializer = (options?: {
  signal?: AbortSignal;
}) => Promise<CronCreatorToolAuthorityMaterialization>;

type CronCreatorAuthorityResolverScope = {
  resolve: CronCreatorAuthorityMaterializer;
  runId: string;
};

export function createCronCreatorAuthorityCapability(
  runId: string,
  callerOrigin: CronScheduledToolCallerOrigin = { kind: "unknown" },
  managementEntitlement?: CronManagementEntitlement,
  isCurrent?: () => boolean,
  channelRequester?: CronAuthenticatedChannelRequester,
  callerScopedCreation?: true,
  personal?: Pick<
    CronCreatorAuthorityRunScope,
    "personalProfileId" | "personalEditsOnly" | "personalReminder"
  >,
): CronCreatorAuthorityCapability | undefined {
  const normalizedRunId = runId.trim();
  return normalizedRunId
    ? createCronCreatorAuthorityRunScope(
        normalizedRunId,
        callerOrigin,
        managementEntitlement,
        isCurrent,
        channelRequester,
        callerScopedCreation,
        personal,
      )
    : undefined;
}

const activeCronCreatorAuthority = new AsyncContext<CronCreatorAuthorityRunScope>(
  Symbol("cronCreatorAuthority"),
);
const activeCronCreatorAuthorityResolver = new AsyncContext<CronCreatorAuthorityResolverScope>(
  Symbol("cronCreatorAuthorityResolver"),
);

export type PersonalReminderDelegation = Readonly<{
  origin: NonNullable<CronCreatorAuthorityCapability["personalReminder"]>;
  isCurrent: () => boolean;
  /** Transfer the ingress-owned human source to the accepting child, exactly once. */
  claim: () => { isCurrent: () => boolean; release: () => void } | undefined;
}>;
const personalReminderDelegations = resolveGlobalSingleton(
  Symbol.for("openclaw.personalReminderDelegations"),
  () => new WeakSet<object>(),
);
const personalReminderCancellationSignals = new WeakMap<
  CronCreatorAuthorityCapability,
  AbortSignal
>();

/** Bind the admitted reply input cancellation fence even without channel lifecycle options. */
export function bindPersonalReminderCancellationSignal(runId: string, signal: AbortSignal): void {
  const scope = activeCronCreatorAuthority.getStore();
  if (!scope?.personalReminder || !scope.active || scope.runId !== runId) {
    return;
  }
  personalReminderCancellationSignals.set(scope, signal);
}

/** Capture only an active host-owned parent run, never child-supplied routing or identity. */
export function capturePersonalReminderDelegation(
  operator?: AdmittedRunOperatorAuthority,
): PersonalReminderDelegation | undefined {
  const scope = activeCronCreatorAuthority.getStore();
  const caller = getGatewayToolCallerIdentity();
  const authority = caller?.approvalAuthority;
  if (
    !scope?.personalReminder ||
    !scope.active ||
    scope.signal.aborted ||
    scope.isCurrent?.() === false ||
    !authority ||
    authority.operationalRunInstance.runId !== scope.runId ||
    !validateAgentRunDelegatedAuthority(authority) ||
    !operator ||
    operator.signal?.aborted ||
    !scope.isCurrent ||
    operator.profileId !== scope.personalReminder.profileId
  ) {
    return undefined;
  }
  try {
    assertAdmittedRunOperatorAuthority(operator);
  } catch {
    return undefined;
  }
  const sourceIsCurrent = scope.isCurrent;
  const cancellation = personalReminderCancellationSignals.get(scope);
  // Without an independently observable cancellation fence, do not hand a
  // child authority that could survive an explicit cancellation of its parent.
  if (!cancellation) {
    return undefined;
  }
  const isParentCurrent = () =>
    scope.active &&
    !scope.signal.aborted &&
    !cancellation.aborted &&
    !operator.signal?.aborted &&
    sourceIsCurrent() &&
    validateAgentRunDelegatedAuthority(authority);
  let claimed = false;
  const captured = Object.freeze({
    origin: scope.personalReminder,
    isCurrent: isParentCurrent,
    claim: () => {
      if (claimed || !isParentCurrent()) {
        return undefined;
      }
      claimed = true;
      let released = false;
      return {
        isCurrent: () => {
          if (released || cancellation.aborted || operator.signal?.aborted) {
            return false;
          }
          try {
            return sourceIsCurrent();
          } catch {
            return false;
          }
        },
        release: () => {
          if (!released) {
            released = true;
          }
        },
      };
    },
  });
  personalReminderDelegations.add(captured);
  return captured;
}

export function isPersonalReminderDelegation(value: unknown): value is PersonalReminderDelegation {
  return typeof value === "object" && value !== null && personalReminderDelegations.has(value);
}

/** Retain the Cron-only fence when tools materialize outside their creator scope. */
export function bindActiveCronAuthorityCurrentness(
  runId: string | undefined,
): (() => boolean) | undefined {
  const scope = activeCronCreatorAuthority.getStore();
  return scope?.active && scope.runId === runId?.trim() ? scope.isCurrent : undefined;
}

function getCronManagementScope(runId: string | undefined) {
  const scope = activeCronCreatorAuthority.getStore();
  return scope && (scope.managementEntitlement || scope.personalProfileId) && scope.runId === runId
    ? scope
    : undefined;
}

/** A task tool may use the personal grant already issued to this run, not the session label. */
export function readPersonalCronGrant(runId: string | undefined) {
  const scope = getCronManagementScope(runId);
  return scope?.active && !scope.signal.aborted && scope.personalProfileId
    ? {
        profileId: scope.personalProfileId,
        editsOnly: scope.personalEditsOnly,
        callerScopedCreation: scope.callerScopedCreation,
      }
    : undefined;
}

/** Retain only the live Cron scope; late CLI admission still supplies caller authority. */
export function bindCronManagementToolConstruction(
  runId: string | undefined,
): (<T>(run: () => T) => T) | undefined {
  const scope = getCronManagementScope(runId?.trim());
  if (!scope) {
    return undefined;
  }
  return <T>(run: () => T): T => {
    if (!scope.active || scope.signal.aborted || scope.isCurrent?.() === false) {
      return activeCronCreatorAuthority.exit(run);
    }
    return activeCronCreatorAuthority.run(scope, run);
  };
}

/** Retain the exact scope for callbacks invoked outside their creation context. */
export function bindRequesterYieldCronAuthority(
  runId: string | undefined,
): (<T>(run: () => T) => T) | undefined {
  const scope = getCronManagementScope(runId);
  const authority = getGatewayToolCallerIdentity()?.approvalAuthority;
  if (!scope || !authority || authority.operationalRunInstance.runId !== runId) {
    return undefined;
  }
  return <T>(run: () => T): T => {
    const caller = getGatewayToolCallerIdentity()?.approvalAuthority;
    if (
      !scope.active ||
      scope.signal.aborted ||
      caller?.operationalRunInstance.instanceId !== authority.operationalRunInstance.instanceId ||
      !validateAgentRunDelegatedAuthority(authority)
    ) {
      return activeCronCreatorAuthority.exit(run);
    }
    return activeCronCreatorAuthority.run(scope, run);
  };
}

/** Capture live management before the requester yields. */
export function captureActiveCronManagementAuthority(params: {
  runId: string;
  sessionKey: string;
  agentId: string;
}):
  | {
      sessionId: string;
      lifecycleGeneration: string;
      managementEntitlement?: CronManagementEntitlement;
      personalProfileId?: string;
      isActive: () => boolean;
    }
  | undefined {
  const scope = getCronManagementScope(params.runId);
  const caller = getGatewayToolCallerIdentity();
  const authority = caller?.approvalAuthority;
  const context = getAgentRunContext(params.runId);
  const sessionId = context?.sessionId;
  if (
    !scope ||
    scope.personalEditsOnly ||
    caller?.sessionKey !== params.sessionKey ||
    caller.agentId !== params.agentId ||
    context?.sessionKey !== params.sessionKey ||
    context.agentId !== params.agentId ||
    !sessionId ||
    !authority ||
    authority.operationalRunInstance.runId !== params.runId
  ) {
    return undefined;
  }
  const isActive = () => {
    try {
      caller.receiptAuthority?.();
      return (
        scope.active &&
        !scope.signal.aborted &&
        scope.isCurrent?.() !== false &&
        !caller.approvalSignals?.some((signal) => signal.aborted) &&
        getAgentRunContext(params.runId) === context &&
        validateAgentRunDelegatedAuthority(authority)
      );
    } catch {
      return false;
    }
  };
  return isActive()
    ? {
        sessionId,
        lifecycleGeneration: authority.lifecycleGeneration,
        managementEntitlement: scope.managementEntitlement,
        personalProfileId: scope.personalProfileId,
        isActive,
      }
    : undefined;
}

/** Bind at tool construction, never rediscover authority from model arguments or routes. */
export function bindCronManagementGrant(runId: string | undefined, config?: OpenClawConfig) {
  if (!isCronModelManagementAllowed(config)) {
    return undefined;
  }
  const scope = activeCronCreatorAuthority.getStore();
  const authority = getGatewayToolCallerIdentity()?.approvalAuthority;
  if (
    !scope?.managementEntitlement ||
    !scope.active ||
    scope.signal.aborted ||
    scope.isCurrent?.() === false ||
    scope.runId !== runId ||
    !authority ||
    authority.operationalRunInstance.runId !== runId ||
    !validateAgentRunDelegatedAuthority(authority)
  ) {
    return undefined;
  }
  const managementOnly = scope.callerOrigin.kind === "unknown" && !scope.callerScopedCreation;
  const allowsMethod = (method: string) =>
    !managementOnly ||
    CRON_MANAGEMENT_METHODS.some((allowed) => allowed === method) ||
    (Boolean(scope.personalProfileId) && (method === "cron.plan" || method === "cron.add"));
  return {
    managementOnly,
    allowsMethod,
    mint: (method: string, signal?: AbortSignal) => {
      if (!CRON_MANAGEMENT_METHODS.some((allowed) => allowed === method)) {
        if (!allowsMethod(method)) {
          throw new Error(
            "This management-only turn can only list, get, update, run, remove, or bind automations. Use the Automations page for other actions.",
          );
        }
        return undefined;
      }
      return mintCronCreatorAuthorityGrant(scope, signal, undefined, { method, authority });
    },
  };
}

/** Retains authenticated provenance before late CLI admission without execution authority. */
export function captureCronRequesterGrantIssuer(runId: string | undefined) {
  const scope = activeCronCreatorAuthority.getStore();
  const creatorProfileId =
    scope?.personalReminder?.profileId ??
    requesterCreatorProfileId(getGatewayToolCallerIdentity()?.requesterOrigin);
  if (!scope || !hasCronAuthenticatedRequester(scope) || scope.runId !== runId) {
    return undefined;
  }
  return Object.assign(
    (
      authority: AgentRunDelegatedAuthority,
      signal?: AbortSignal,
      sourceIsCurrent?: () => boolean,
    ) => {
      const isCurrent = () =>
        authority.operationalRunInstance.runId === scope.runId &&
        validateAgentRunDelegatedAuthority(authority) &&
        sourceIsCurrent?.() !== false;
      return mintCronCreatorAuthorityGrant(
        scope,
        signal,
        undefined,
        undefined,
        "requester",
        isCurrent,
        creatorProfileId,
      );
    },
    { personalReminder: scope.personalReminder },
  );
}

/** Captures authenticated requester facts independently of full tool-surface materialization. */
export function bindCronRequesterGrant(runId: string | undefined) {
  const issue = captureCronRequesterGrantIssuer(runId);
  const authority = getGatewayToolCallerIdentity()?.approvalAuthority;
  return issue &&
    authority &&
    authority.operationalRunInstance.runId === runId &&
    validateAgentRunDelegatedAuthority(authority)
    ? Object.assign((signal?: AbortSignal) => issue(authority, signal), {
        personalReminder: activeCronCreatorAuthority.getStore()?.personalReminder,
      })
    : undefined;
}

export function isFreshChannelCronAuthorityTurn(params: {
  messageProvider?: string;
  senderId?: string;
  scheduledAutomation?: boolean;
  isRoomEvent: boolean;
  inputProvenance?: unknown;
  spawnedBy?: string;
  suppressNextUserMessagePersistence?: boolean;
}): boolean {
  return (
    Boolean(params.messageProvider) &&
    Boolean(normalizeOptionalString(params.senderId)) &&
    !params.scheduledAutomation &&
    !params.isRoomEvent &&
    params.inputProvenance === undefined &&
    params.spawnedBy === undefined &&
    params.suppressNextUserMessagePersistence !== true
  );
}
/** Owns one explicitly transported creator-authority capability until run settlement. */
export function runWithCronCreatorAuthorityCapability<T>(
  scope: CronCreatorAuthorityCapability,
  run: () => T,
  signal?: AbortSignal,
): T {
  const revoke = () => revokeCronCreatorAuthorityRunScope(scope);
  if (signal) {
    personalReminderCancellationSignals.set(scope, signal);
  }
  signal?.addEventListener("abort", revoke, { once: true });
  if (signal?.aborted) {
    revoke();
  }
  try {
    const result = activeCronCreatorAuthority.run(scope, run);
    if (isPromiseLike(result)) {
      return Promise.resolve(result).finally(() => {
        signal?.removeEventListener("abort", revoke);
        revoke();
      }) as T;
    }
    signal?.removeEventListener("abort", revoke);
    revoke();
    return result;
  } catch (error) {
    signal?.removeEventListener("abort", revoke);
    revoke();
    throw error;
  }
}

/** Installs an explicitly transported capability only for synchronous tool construction. */
export function runWithCronCreatorAuthorityCapabilityResolver<T>(params: {
  capability: CronCreatorAuthorityCapability | undefined;
  runId: string | undefined;
  resolve: CronCreatorAuthorityMaterializer;
  run: () => T;
}): T {
  const normalizedRunId = params.runId?.trim();
  const authority = params.capability;
  if (!normalizedRunId || authority?.active !== true || authority.runId !== normalizedRunId) {
    return params.run();
  }
  return activeCronCreatorAuthority.run(authority, () =>
    activeCronCreatorAuthorityResolver.run(
      { runId: normalizedRunId, resolve: params.resolve },
      params.run,
    ),
  );
}

/** Carries a bundled-Codex resolver through synchronous core tool construction. */
export function runWithCronCreatorAuthorityResolver<T>(params: {
  runId: string;
  resolve: CronCreatorAuthorityMaterializer;
  run: () => T;
}): T {
  return activeCronCreatorAuthorityResolver.run(
    { runId: params.runId.trim(), resolve: params.resolve },
    params.run,
  );
}

/** Binds the resolver to the exact active run and revokes retained callbacks at settlement. */
export function bindActiveCronCreatorAuthorityResolver(
  runId: string | undefined,
): CronCreatorAuthorityResolver | undefined {
  const authority = activeCronCreatorAuthority.getStore();
  const resolver = activeCronCreatorAuthorityResolver.getStore();
  const normalizedRunId = runId?.trim();
  if (
    !normalizedRunId ||
    resolver?.runId !== normalizedRunId ||
    authority?.active !== true ||
    authority.runId !== normalizedRunId ||
    authority.personalEditsOnly ||
    ((authority.managementEntitlement ||
      (authority.personalProfileId && !authority.callerScopedCreation)) &&
      authority.callerOrigin.kind === "unknown")
  ) {
    return undefined;
  }
  const resolve = resolver.resolve;
  const creatorProfileId = requesterCreatorProfileId(
    getGatewayToolCallerIdentity()?.requesterOrigin,
  );
  return async (options) => {
    // Tool callbacks can run after construction; retain the exact scope object
    // and let its owner revoke it when the admitted run settles.
    const operationSignal = options?.signal;
    authority.signal.throwIfAborted();
    operationSignal?.throwIfAborted();
    if (authority.isCurrent?.() === false) {
      throw new Error("This agent run is no longer active. Start a new turn to retry.");
    }
    const signal = operationSignal
      ? AbortSignal.any([authority.signal, operationSignal])
      : authority.signal;
    const snapshot = await resolve({ signal });
    authority.signal.throwIfAborted();
    operationSignal?.throwIfAborted();
    if (!authority.active) {
      authority.signal.throwIfAborted();
    }
    return Object.freeze({
      tools: snapshot.tools,
      provenance: snapshot.provenance,
      grant: mintCronCreatorAuthorityGrant(
        authority,
        operationSignal,
        snapshot.runtimeAuthority,
        undefined,
        "runtime",
        undefined,
        creatorProfileId,
      ),
      ...(snapshot.runtimeAuthority ? { holdsRuntimeAuthority: true as const } : {}),
    });
  };
}

/** Retains the exact admitted owner turn only while its run scope remains live. */
export function bindActiveOperatorTurnAuthority(runId: string | undefined):
  | {
      source: "channel-owner" | "local";
      assertActive: () => void;
    }
  | undefined {
  const authority = activeCronCreatorAuthority.getStore();
  const normalizedRunId = runId?.trim();
  if (
    !normalizedRunId ||
    authority?.active !== true ||
    authority.runId !== normalizedRunId ||
    authority.callerOrigin.kind === "unknown"
  ) {
    return undefined;
  }
  return {
    source: authority.callerOrigin.kind === "local" ? "local" : "channel-owner",
    assertActive: () => {
      authority.signal.throwIfAborted();
      if (
        !authority.active ||
        authority.runId !== normalizedRunId ||
        authority.isCurrent?.() === false
      ) {
        authority.signal.throwIfAborted();
        throw new Error("The message turn has ended. Start a new turn to retry.");
      }
    },
  };
}
