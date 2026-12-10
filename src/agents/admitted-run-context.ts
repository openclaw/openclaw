/** Canonical operational instance and optional enabled execution-identity evidence. */
import type { ProviderModelRef as ModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { isExecutionIdentityCollectionEnabled } from "../audit/audit-config.js";
import {
  createExecutionIdentityAdmissionToken,
  enqueueExecutionIdentityContextAtAdmission,
  type ExecutionIdentityAdmissionFacts,
  type ExecutionIdentityAdmissionToken,
} from "../audit/execution-identity-admission.js";
import { executionIdentitySpawnAdmission } from "../audit/execution-identity-spawn-admission.js";
import type { SessionActor } from "../config/sessions/session-entry-provenance.js";
import {
  composeSessionSourceAssertion,
  prepareSessionSourceScope,
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeGatewayOperatorRecoverySnapshot } from "../gateway/operator-run-recovery-source.codec.js";
import {
  captureAgentRunDelegatedSourceAssertion,
  claimAgentRunDelegatedAuthority,
  getAgentRunLifecycleGeneration,
  readAgentRunDelegatedAuthorityFailure,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { scopeOperatorAccessDecisions } from "../infra/operator-access-decision.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { prepareGatewayContextBindingOwner } from "../plugins/runtime/gateway-context-binding-owner.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";
import {
  createOperationalRunInstanceRef,
  type OperationalRunInstanceRef,
} from "./operational-run-instance.js";
import { isOperatorAccessProgramAllowed } from "./operator-access-program.js";

type OperatorModelSelection = ModelRef & {
  cyberAccessProgram?: CyberAccessProgram;
  /** The caller took this model from config, not from the request. */
  configuredDefault?: boolean;
};

export {
  createOperationalRunInstanceRef,
  type OperationalRunInstanceRef,
} from "./operational-run-instance.js";

/** Exact context carried by one admitted execution and every retry/fallback it owns. */
export type AdmittedRunContext = Readonly<{
  operationalRunInstance: OperationalRunInstanceRef;
  /** Scheduler-authored ingress authority, independent of optional audit collection. */
  admissionSource?: "operator-schedule" | "requester-schedule";
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
}>;

export type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";

// Source and bundled module instances must recognize the same host-issued object.
const operatorAuthorityIssuers = resolveGlobalSingleton(
  Symbol.for("openclaw.admittedRunOperatorAuthority.issuers"),
  () => new WeakSet<object>(),
);

function standingProfileId(authority: AdmittedRunOperatorAuthority) {
  if (authority.participationCeiling) {
    return undefined;
  }
  assertAdmittedRunOperatorAuthority(authority);
  authority.signal?.throwIfAborted();
  return authority.profileId;
}

export function readAuthenticatedHumanSource(authority: AdmittedRunOperatorAuthority | undefined) {
  return authority?.authenticatedHuman && !authority.roleSessionKey
    ? standingProfileId(authority)
    : undefined;
}

export function readRoleHandoffSource(
  authority: AdmittedRunOperatorAuthority | undefined,
  requesterSessionKey: string | undefined,
) {
  return requesterSessionKey && authority?.roleSessionKey === requesterSessionKey
    ? standingProfileId(authority)
    : undefined;
}

export function childRoleAssignment(
  authority: AdmittedRunOperatorAuthority | undefined,
  parentKey: string | undefined,
  agentId: string,
  assignedBy: SessionActor | undefined,
) {
  const sourceProfileId =
    parentKey &&
    (readRoleHandoffSource(authority, parentKey) ?? readAuthenticatedHumanSource(authority));
  if (!sourceProfileId) {
    return undefined;
  }
  return {
    actor: { type: "agent" as const, id: agentId },
    assignedBy,
    sourceProfileId,
    assignedAt: Date.now(),
  };
}

/** An assigned role has caller-scoped automations only for its own live case. */
export function hasCaseAutomationAuthority(
  authority: AdmittedRunOperatorAuthority | undefined,
  sessionKey: string | undefined,
) {
  return Boolean(
    authority &&
    authority.grant.automations !== "none" &&
    readRoleHandoffSource(authority, sessionKey),
  );
}

/** Host-only construction; public reply options cannot manufacture a source capability. */
export function createAdmittedRunOperatorAuthority(
  source: AdmittedRunOperatorAuthority,
): AdmittedRunOperatorAuthority {
  const readCurrentRoleFacts = source.readCurrentRoleFacts;
  const recoverySnapshot =
    source.participationCeiling && source.recoverySnapshot
      ? normalizeGatewayOperatorRecoverySnapshot({
          ...source.recoverySnapshot,
          version: 2,
          participationCeiling: source.participationCeiling,
          scopes: intersectOperatorScopes(source.recoverySnapshot.scopes, source.scopes),
        })
      : source.recoverySnapshot;
  const authority = Object.freeze({
    profileId: source.profileId,
    canonicalIdentity:
      source.canonicalIdentity &&
      Object.freeze({
        profileId: source.canonicalIdentity.profileId,
      }),
    clientId: source.clientId,
    openclawIdPrincipal: source.openclawIdPrincipal
      ? freezeJsonSnapshot(structuredClone(source.openclawIdPrincipal))
      : undefined,
    device: source.device && Object.freeze({ ...source.device }),
    deviceScopeCeiling: source.deviceScopeCeiling && Object.freeze([...source.deviceScopeCeiling]),
    authPolicy: source.authPolicy && Object.freeze({ ...source.authPolicy }),
    sharedGeneration: source.sharedGeneration,
    ingress:
      source.ingress &&
      Object.freeze({
        ...source.ingress,
        principal: Object.freeze({ ...source.ingress.principal }),
        scopeCeiling: Object.freeze([...source.ingress.scopeCeiling]),
      }),
    recoverySnapshot: recoverySnapshot
      ? freezeJsonSnapshot(structuredClone(recoverySnapshot))
      : undefined,
    recoverySnapshotUnavailableReason:
      source.recoverySnapshot && !recoverySnapshot
        ? ("decode-failed" as const)
        : source.recoverySnapshotUnavailableReason,
    channelRecoverySource: source.channelRecoverySource
      ? Object.freeze({
          reference: Object.freeze({ ...source.channelRecoverySource.reference }),
          modelPolicy: source.channelRecoverySource.modelPolicy,
        })
      : undefined,
    channelOwner: source.channelOwner && Object.freeze({ ...source.channelOwner }),
    localOwner: source.localOwner,
    scopes: Object.freeze([...source.scopes]),
    grant: source.grant,
    originStartGrant: source.originStartGrant,
    roleSessionKey: source.roleSessionKey,
    authenticatedHuman: source.authenticatedHuman,
    participationCeiling: source.participationCeiling
      ? freezeJsonSnapshot(structuredClone(source.participationCeiling))
      : undefined,
    gatewayAccessGrant: source.gatewayAccessGrant
      ? Object.freeze({ ...source.gatewayAccessGrant })
      : source.gatewayAccessGrant,
    source: source.source ?? {},
    invocation: source.invocation,
    signal: source.signal,
    retain: source.retain,
    get modelPolicy() {
      return source.modelPolicy;
    },
    readCurrentRoleFacts,
    rolePolicy: source.rolePolicy
      ? Object.freeze({
          ...source.rolePolicy,
          ...(source.rolePolicy.accessPrograms
            ? {
                accessPrograms: Object.freeze({
                  cyber: Object.freeze(
                    [...new Set(source.rolePolicy.accessPrograms.cyber)].toSorted(),
                  ),
                }),
              }
            : {}),
          agents:
            source.rolePolicy.agents === "*"
              ? "*"
              : Object.freeze([...new Set(source.rolePolicy.agents)].toSorted()),
        })
      : undefined,
  });
  operatorAuthorityIssuers.add(authority);
  return authority;
}

export function assertAdmittedRunOperatorAuthority(
  authority: unknown,
): asserts authority is AdmittedRunOperatorAuthority {
  if (!authority || typeof authority !== "object" || !operatorAuthorityIssuers.has(authority)) {
    throw new Error("operator run authority must be issued by the host");
  }
}

/** Selection never grants authority; callers must pass the original host-issued source. */
export function assertOperatorModelAllowed(
  authority: AdmittedRunOperatorAuthority | undefined,
  model: OperatorModelSelection | undefined,
): void {
  createOperatorModelSelectionAssertion(authority, model)();
}

/** Applies the admitted model policy to a selection as a write guard. */
export function createOperatorModelSelectionAssertion(
  authority: AdmittedRunOperatorAuthority | undefined,
  model: OperatorModelSelection | undefined,
): SessionSourceAssertion {
  return composeSessionSourceAssertion([], () => {
    if (!authority) {
      return;
    }
    assertAdmittedRunOperatorAuthority(authority);
    const policy = authority.modelPolicy;
    if (policy && (!model || !policy.allows(model))) {
      throw new Error(
        "Your operator role cannot use this model. Choose an allowed model or ask a gateway administrator to update your role's model policy.",
      );
    }
    assertOperatorAccessProgramAllowed(authority, model?.cyberAccessProgram);
  });
}

/** Clearing a stale Access selection must not require permission to its old model. */
export function assertOperatorAccessProgramAllowed(
  authority: AdmittedRunOperatorAuthority | undefined,
  program: CyberAccessProgram | undefined,
): void {
  if (!authority) {
    return;
  }
  assertAdmittedRunOperatorAuthority(authority);
  if (!isOperatorAccessProgramAllowed(authority, program)) {
    throw new Error(
      "Your operator role cannot use this Access level. Choose Standard or ask a gateway administrator to grant this Access level to your role.",
    );
  }
}

/** Keeps one selected model bound to the admitted policy until release or Stop. */
export function bindOperatorModelExecution(
  authority: AdmittedRunOperatorAuthority | undefined,
  model: OperatorModelSelection | undefined,
  mapAuthorizationError?: (error: unknown) => Error,
): Readonly<{ signal: AbortSignal; assertCurrent: () => void; release: () => void }> | undefined {
  if (!authority) {
    return undefined;
  }
  const selected = model ? { ...model } : undefined;
  const assertModelAllowed = createOperatorModelSelectionAssertion(authority, selected);
  const mapError = (error: unknown) =>
    isOperatorAuthorityUnavailable(error) ? error : (mapAuthorizationError?.(error) ?? error);
  let releaseAuthority: (() => void) | undefined;
  try {
    assertModelAllowed();
    releaseAuthority = authority.retain?.();
  } catch (error) {
    throw mapError(error);
  }
  const revoked = new AbortController();
  let released = false;
  const assertCurrent = () => {
    if (released) {
      throw mapError(new Error("This agent run is no longer active. Start a new turn to retry."));
    }
    revoked.signal.throwIfAborted();
  };
  const onSourceAbort = () => revoked.abort(mapError(authority.signal?.reason));
  authority.signal?.addEventListener("abort", onSourceAbort, { once: true });
  return {
    signal: revoked.signal,
    assertCurrent,
    release: () => {
      if (!released) {
        released = true;
        authority.signal?.removeEventListener("abort", onSourceAbort);
        releaseAuthority?.();
      }
    },
  };
}

/** Prepared and admitted paths share the same source throughout retries and detached work. */
export function readRunOperatorAuthority(params: {
  preparedRunAdmission?: PreparedAgentRunAdmission;
  admittedRunContext?: AdmittedRunContext;
}): AdmittedRunOperatorAuthority | undefined {
  return (
    readAdmittedRunOperatorAuthority(params.admittedRunContext) ??
    readPreparedRunOperatorAuthority(params.preparedRunAdmission)
  );
}

export type PreparedAgentRunAdmission = Readonly<{
  operationalRunInstance: OperationalRunInstanceRef;
  /** Exact post-prepare owner; repeated fallback/retry returns the same object. */
  admit: (
    runtimeKind: ExecutionIdentityAdmissionFacts["runtime"]["kind"],
    runtimeInstanceId?: string,
  ) => Promise<AdmittedRunContext>;
  /** Checks latched source revocation after normal close; never grants execution authority. */
  assertSourceCurrent: () => void;
  /** Checks open preparation and its exact admitted owner without evaluating source predicates. */
  assertCurrent: () => void;
  /** Host-only source restriction available before the runtime prepares its tools. */
  readOperatorAuthority?: () => AdmittedRunOperatorAuthority | undefined;
  /** Idempotently closes the exact delegated approval lease, if admission occurred. */
  close: () => void;
}>;

type DelegatedAuthorityLease = {
  authority: AgentRunDelegatedAuthority;
  foregroundClosed: boolean;
  assertSourceCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
};

const delegatedAuthorityLeases = new WeakMap<AdmittedRunContext, DelegatedAuthorityLease>();
const admittedContextsByAuthority = new WeakMap<AgentRunDelegatedAuthority, AdmittedRunContext>();
const activeNativeHookRecoveryLeases = new Map<
  string,
  { lease: DelegatedAuthorityLease; releaseOperatorAuthority?: () => void }
>();

/** Reprepare source predicates after the caller establishes an exact transcript fence. */
export function runWithPreparedRunSourceScope<T>(
  params: {
    preparedRunAdmission?: PreparedAgentRunAdmission;
    admittedRunContext?: AdmittedRunContext;
  },
  run: () => Promise<T>,
): Promise<T> {
  let assertion = params.preparedRunAdmission?.assertSourceCurrent;
  if (params.admittedRunContext) {
    const captured = resolveAdmittedRunActiveAssertion(params.admittedRunContext);
    if (!captured) {
      return Promise.reject(
        new Error("This agent run is no longer active. Start a new turn to retry."),
      );
    }
    assertion = captured;
  }
  return runWithSessionSourceScope(assertion, run, { checkAfter: false });
}

function bindAdmittedRunDelegatedAuthority(
  context: AdmittedRunContext,
  assertSourceCurrent?: () => void,
  operatorAuthority?: AdmittedRunOperatorAuthority,
): void {
  const authority = claimAgentRunDelegatedAuthority(
    context.operationalRunInstance,
    assertSourceCurrent,
  );
  const previousRecovery = activeNativeHookRecoveryLeases.get(context.operationalRunInstance.runId);
  activeNativeHookRecoveryLeases.delete(context.operationalRunInstance.runId);
  previousRecovery?.releaseOperatorAuthority?.();
  const lease = { authority, foregroundClosed: false, assertSourceCurrent, operatorAuthority };
  delegatedAuthorityLeases.set(context, lease);
  if (!admittedContextsByAuthority.has(authority)) {
    admittedContextsByAuthority.set(authority, context);
  }
}

/** Reads the immutable outer-run authority without reviving a closed claim. */
export function getAdmittedRunDelegatedAuthority(
  context: AdmittedRunContext,
): AgentRunDelegatedAuthority | undefined {
  const lease = delegatedAuthorityLeases.get(context);
  return lease && !lease.foregroundClosed && validateAgentRunDelegatedAuthority(lease.authority)
    ? lease.authority
    : undefined;
}

/** Captures the operator's source lifetime from a live run, including for detached children. */
export function readAdmittedRunOperatorAuthority(
  context: AdmittedRunContext | undefined,
): AdmittedRunOperatorAuthority | undefined {
  if (!context) {
    return undefined;
  }
  const operatorAuthority = delegatedAuthorityLeases.get(context)?.operatorAuthority;
  if (!operatorAuthority) {
    return undefined;
  }
  if (!getAdmittedRunDelegatedAuthority(context)) {
    throw new Error("This agent run is no longer active. Start a new turn to retry.");
  }
  return operatorAuthority;
}

/** Reads the same source ceiling used by admission without minting run authority. */
export function readPreparedRunOperatorAuthority(
  prepared: PreparedAgentRunAdmission | undefined,
): AdmittedRunOperatorAuthority | undefined {
  const authority = prepared?.readOperatorAuthority?.();
  if (authority !== undefined) {
    assertAdmittedRunOperatorAuthority(authority);
  }
  return authority;
}

/** Reads the original admission source only through its exact live authority. */
export function getAdmittedRunSource(
  authority: AgentRunDelegatedAuthority | undefined,
): AdmittedRunContext["admissionSource"] {
  const context = authority && admittedContextsByAuthority.get(authority);
  return context && getAdmittedRunDelegatedAuthority(context) === authority
    ? context.admissionSource
    : undefined;
}

/** Reads the initiating profile only from the host's exact active admission lease. */
export function getAdmittedRunOperatorProfileId(
  authority: AgentRunDelegatedAuthority,
): string | undefined {
  const context = admittedContextsByAuthority.get(authority);
  if (!context || getAdmittedRunDelegatedAuthority(context) !== authority) {
    return undefined;
  }
  return readAdmittedRunOperatorAuthority(context)?.profileId;
}

/** Stop, run occurrence and the run's registry session source, for work that crosses an await. */
export function resolveAdmittedRunActiveAssertion(
  context: AdmittedRunContext,
  signal?: AbortSignal,
) {
  const lease = delegatedAuthorityLeases.get(context);
  if (!lease || lease.foregroundClosed) {
    return undefined;
  }
  const { authority } = lease;
  const operationalRunInstance = context.operationalRunInstance;
  const refuse = (): never => {
    throw new Error(
      "This agent run is no longer active. Start a new turn to retry.",
      readAgentRunDelegatedAuthorityFailure(authority),
    );
  };
  const source = captureAgentRunDelegatedSourceAssertion(authority, refuse);
  if (!source) {
    return undefined;
  }
  const assertLocalCurrent = (assertSource: () => void) => {
    if (
      signal?.aborted ||
      context.operationalRunInstance !== operationalRunInstance ||
      lease.foregroundClosed
    ) {
      refuse();
    }
    assertSource();
  };
  return Object.assign(
    composeSessionSourceAssertion([source.assertCurrent], assertLocalCurrent, {
      synchronousCheck: true,
    }),
    {
      assertScopeCurrent: () => assertLocalCurrent(source.assertBinding),
    },
  );
}

/** Idempotently compare-releases the authority captured by this admission. */
export function closeAdmittedRunDelegatedAuthority(context: AdmittedRunContext): boolean {
  const lease = delegatedAuthorityLeases.get(context);
  if (!lease || lease.foregroundClosed) {
    return false;
  }
  lease.foregroundClosed = true;
  releaseAgentRunDelegatedAuthority(lease.authority);
  return true;
}

type AdmittedRunBeforeToolCallRecovery = Readonly<{
  assertActive: () => void;
  release: () => void;
}>;

/** Recovery-only lease for the already-created native pre-tool policy callback. */
export function retainAdmittedRunBeforeToolCallRecovery(
  context: AdmittedRunContext,
): AdmittedRunBeforeToolCallRecovery | undefined {
  const lease = delegatedAuthorityLeases.get(context);
  const runId = context.operationalRunInstance.runId;
  if (
    !lease ||
    lease.foregroundClosed ||
    activeNativeHookRecoveryLeases.has(runId) ||
    !validateAgentRunDelegatedAuthority(lease.authority)
  ) {
    return undefined;
  }
  const recovery = {
    lease,
    releaseOperatorAuthority: lease.operatorAuthority?.retain?.(),
  };
  activeNativeHookRecoveryLeases.set(runId, recovery);
  const assertActive = () => {
    // Retaining native policy outlives the foreground claim, never its source owner.
    lease.assertSourceCurrent?.();
    if (
      getAgentRunLifecycleGeneration() !== lease.authority.lifecycleGeneration ||
      activeNativeHookRecoveryLeases.get(runId) !== recovery
    ) {
      throw new Error("admitted run native hook recovery is no longer active");
    }
  };
  return {
    assertActive,
    release: () => {
      if (activeNativeHookRecoveryLeases.get(runId) === recovery) {
        activeNativeHookRecoveryLeases.delete(runId);
        recovery.releaseOperatorAuthority?.();
      }
    },
  };
}

/** Prepares a system-owned run without selecting its eventual execution runtime early. */
export function prepareSystemAgentRunAdmission(
  cfg: OpenClawConfig,
  runId: string,
  agentId: string,
  boundary: string,
  assertSourceCurrent?: () => void,
  operatorAuthority?: AdmittedRunOperatorAuthority,
): PreparedAgentRunAdmission {
  return prepareAgentRunAdmission({
    cfg,
    operationalRunInstance: createOperationalRunInstanceRef(runId),
    assertSourceCurrent,
    operatorAuthority,
    facts: {
      runId,
      agentId,
      ingress: { kind: "system", boundary, state: "present" },
    },
  });
}

/**
 * Freezes ingress facts before preparation while deferring allocation/capture until the
 * authoritative runtime owner is selected immediately before execution.
 */
export function prepareAgentRunAdmission(params: {
  cfg: OpenClawConfig;
  admissionSource?: AdmittedRunContext["admissionSource"];
  facts: Omit<ExecutionIdentityAdmissionFacts, "runtime">;
  operationalRunInstance: OperationalRunInstanceRef;
  onAdmitted?: (context: AdmittedRunContext) => void | Promise<void>;
  assertSourceCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}): PreparedAgentRunAdmission {
  const operationalRunInstance = params.operationalRunInstance;
  if (operationalRunInstance.runId !== params.facts.runId) {
    throw new Error("operational run instance disagrees with prepared admission");
  }
  const sourceAssertion = params.assertSourceCurrent;
  const operatorAuthority = params.operatorAuthority;
  if (operatorAuthority !== undefined) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
  }
  const releaseOperatorAuthority = operatorAuthority?.retain?.();
  let sourceFailure: Error | undefined;
  const assertSourceCurrent =
    sourceAssertion &&
    composeSessionSourceAssertion(
      [sourceAssertion],
      scopeOperatorAccessDecisions((assertSources: () => void) => {
        if (sourceFailure) {
          throw sourceFailure;
        }
        try {
          assertSources();
        } catch (error) {
          if (!isOperatorAuthorityUnavailable(error)) {
            sourceFailure = new Error(
              "This agent run is no longer active. Start a new turn to retry.",
              {
                cause: error,
              },
            );
          }
          throw error;
        }
      }),
      { synchronousCheck: true },
    );
  let admittedRuntimeKind: ExecutionIdentityAdmissionFacts["runtime"]["kind"] | undefined;
  let admittedRuntimeInstanceId: string | undefined;
  let admitted: Promise<AdmittedRunContext> | undefined;
  let admittedContext: AdmittedRunContext | undefined;
  let closed = false;
  const assertPreparationOpen = () => {
    if (closed) {
      throw new Error("prepared execution context is already closed");
    }
  };
  const scopedSource = composeSessionSourceAssertion(
    [assertSourceCurrent],
    (assertSource) => {
      assertPreparationOpen();
      assertSource();
    },
    { synchronousCheck: true },
  );
  const prepared: PreparedAgentRunAdmission = Object.freeze({
    operationalRunInstance,
    assertCurrent: () => {
      assertPreparationOpen();
      if (!admittedContext) {
        return;
      }
      const assertActive = resolveAdmittedRunActiveAssertion(admittedContext);
      if (!assertActive) {
        throw new Error("This agent run is no longer active. Start a new turn to retry.");
      }
      assertActive.assertScopeCurrent();
    },
    assertSourceCurrent: Object.assign(
      composeSessionSourceAssertion([assertSourceCurrent], undefined, { synchronousCheck: true }),
      {
        assertScopeCurrent: assertPreparationOpen,
        prepareSessionSourceScope: () => {
          assertPreparationOpen();
          return prepareSessionSourceScope(scopedSource);
        },
      },
    ),
    readOperatorAuthority: () => {
      if (operatorAuthority && closed) {
        throw new Error("This agent run is no longer active. Start a new turn to retry.");
      }
      return operatorAuthority;
    },
    close: () => {
      if (closed) {
        return;
      }
      closed = true;
      if (admittedContext) {
        closeAdmittedRunDelegatedAuthority(admittedContext);
      } else {
        void admitted?.then(closeAdmittedRunDelegatedAuthority).catch(() => undefined);
      }
      releaseOperatorAuthority?.();
    },
    admit: (runtimeKind, runtimeInstanceId) => {
      if (closed) {
        return Promise.reject(new Error("prepared execution context is already closed"));
      }
      // The first runtime that actually executes fixes the captured runtime fact.
      // Later fallback paths reuse this exact admission instead of recapturing identity.
      const fixedRuntimeKind = (admittedRuntimeKind ??= runtimeKind);
      admittedRuntimeInstanceId ??= runtimeInstanceId?.trim() || undefined;
      admitted ??= runWithSessionSourceScope(
        assertSourceCurrent,
        async () => {
          assertSourceCurrent?.();
          const facts = executionIdentitySpawnAdmission({
            operation: "attach",
            value: { ...params.facts, runtime: { kind: fixedRuntimeKind } },
            extra: executionIdentitySpawnAdmission({ operation: "read", value: params.facts }),
          });
          const context = admitPreparedAgentRun({
            cfg: params.cfg,
            admissionSource: params.admissionSource,
            facts,
            operationalRunInstance,
            runtimeInstanceId: admittedRuntimeInstanceId,
          });
          bindAdmittedRunDelegatedAuthority(context, assertSourceCurrent, operatorAuthority);
          admittedContext = context;
          try {
            await params.onAdmitted?.(context);
            if (closed || !getAdmittedRunDelegatedAuthority(context)) {
              throw new Error("prepared execution authority closed during admission");
            }
            return context;
          } catch (error) {
            closeAdmittedRunDelegatedAuthority(context);
            throw error;
          }
        },
        { checkAfter: false },
      );
      return admitted;
    },
  });
  return prepared;
}

/** Resolves a host-only continuation or validates an already-admitted internal caller. */
export async function resolvePreparedRunAdmission(params: {
  runId: string;
  runtimeKind: ExecutionIdentityAdmissionFacts["runtime"]["kind"];
  runtimeInstanceId?: string;
  admittedRunContext?: AdmittedRunContext;
  preparedRunAdmission?: PreparedAgentRunAdmission;
}): Promise<AdmittedRunContext> {
  if (params.admittedRunContext && params.preparedRunAdmission) {
    throw new Error("run cannot carry both prepared and admitted execution contexts");
  }
  const admitted = params.preparedRunAdmission
    ? await params.preparedRunAdmission.admit(params.runtimeKind, params.runtimeInstanceId)
    : params.admittedRunContext;
  if (!admitted || admitted.operationalRunInstance.runId !== params.runId) {
    throw new Error("prepared execution context is unavailable or disagrees with the run");
  }
  const lease = delegatedAuthorityLeases.get(admitted);
  if (lease && !getAdmittedRunDelegatedAuthority(admitted)) {
    throw new Error("This agent run is no longer active. Start a new turn to retry.");
  }
  return admitted;
}

/**
 * Owns the single post-prepare allocation/adoption/capture decision for an execution.
 * Queue loss remains audit loss only; the admitted execution keeps its exact token object.
 */
function admitPreparedAgentRun(params: {
  cfg: OpenClawConfig;
  admissionSource?: AdmittedRunContext["admissionSource"];
  facts: ExecutionIdentityAdmissionFacts;
  operationalRunInstance: OperationalRunInstanceRef;
  runtimeInstanceId?: string;
}): AdmittedRunContext {
  if (params.operationalRunInstance.runId !== params.facts.runId) {
    throw new Error("operational run instance disagrees with prepared admission");
  }
  const operationalRunInstance = params.operationalRunInstance;
  const admitted = {
    operationalRunInstance,
    ...(params.admissionSource ? { admissionSource: params.admissionSource } : {}),
  };
  if (!isExecutionIdentityCollectionEnabled(params.cfg)) {
    return Object.freeze(prepareGatewayContextBindingOwner(admitted));
  }
  const executionIdentityToken = createExecutionIdentityAdmissionToken(params.facts.runId);

  enqueueExecutionIdentityContextAtAdmission(params.facts, {
    enabled: true,
    token: executionIdentityToken,
    runtimeInstanceId: params.runtimeInstanceId,
  });
  return Object.freeze(prepareGatewayContextBindingOwner({ ...admitted, executionIdentityToken }));
}
