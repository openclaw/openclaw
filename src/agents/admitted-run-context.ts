import type { ProviderModelRef as ModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type {
  CyberAccessProgram,
  SessionPermissionMode,
} from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { isExecutionIdentityCollectionEnabled } from "../audit/audit-config.js";
import {
  createExecutionIdentityAdmissionToken,
  enqueueExecutionIdentityContextAtAdmission,
  type ExecutionIdentityAdmissionFacts,
  type ExecutionIdentityAdmissionToken,
} from "../audit/execution-identity-admission.js";
import { executionIdentitySpawnAdmission } from "../audit/execution-identity-spawn-admission.js";
import {
  composeSessionSourceAssertion,
  prepareSessionSourceScope,
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { snapshotTunnelPrincipal } from "../gateway/openclaw-id/tunnel-principal.js";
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
import {
  isOperatorAuthorityUnavailable,
  OperatorAccessProgramDeniedError,
} from "../infra/operator-authority-error.js";
import { prepareGatewayContextBindingOwner } from "../plugins/runtime/gateway-context-binding-owner.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { accessProgramLabels } from "../shared/model-access-program.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";
import {
  createOperationalRunInstanceRef,
  type OperationalRunInstanceRef,
} from "./operational-run-instance.js";
import {
  isOperatorAccessProgramAllowed,
  type OperatorAccessProgramPolicy,
} from "./operator-access-program.js";
import { readScheduledRunAccessPolicy } from "./scheduled-run-access-policy.js";
import { resolveSenderPermissionCeiling } from "./session-permission-mode.js";

type OperatorModelSelection = ModelRef & {
  cyberAccessProgram?: CyberAccessProgram;
  configuredDefault?: boolean;
};

export {
  createOperationalRunInstanceRef,
  type OperationalRunInstanceRef,
} from "./operational-run-instance.js";

export type AdmittedRunContext = Readonly<{
  operationalRunInstance: OperationalRunInstanceRef;
  admissionSource?: "operator-schedule" | "requester-schedule";
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  executionGrant?: ExecutionGrant;
}>;

/** The permission mode and root a run executes under, fixed when the run is admitted. */
export type ExecutionGrant = Readonly<{
  /** The scheduler's restriction survives destination permission changes for this turn. */
  scheduledOwnerReadOnly?: true;
  permissionMode?: SessionPermissionMode;
  sessionRoot?: string;
  /** Destination session root when sessionRoot carries an invited participant's root. */
  destinationSessionRoot?: string;
  /** Narrower mode of the session that sent this request; enforced per call, not in the tool list. */
  permissionCeiling?: SessionPermissionMode;
}>;

/**
 * A session turn's grant: an invited participant's run stays in the root of its source, and a
 * request from a narrower session runs under that session's mode.
 */
export function decideSessionExecutionGrant(params: {
  permissionMode?: SessionPermissionMode;
  sessionRoot?: string;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  senderPermissionMode?: SessionPermissionMode;
}): ExecutionGrant {
  const permissionCeiling = resolveSenderPermissionCeiling(
    params.senderPermissionMode,
    params.permissionMode,
  );
  const participantRoot = params.operatorAuthority?.participationCeiling?.source?.root;
  return {
    permissionMode: params.permissionMode,
    sessionRoot: participantRoot ?? params.sessionRoot,
    ...(participantRoot && params.sessionRoot
      ? { destinationSessionRoot: params.sessionRoot }
      : {}),
    ...(permissionCeiling ? { permissionCeiling } : {}),
  };
}

/**
 * Mode the call-time permission policy narrows to for a sender ceiling. A build must keep the
 * session's tool list, so every ceiling uses Guarded, the narrowest mode whose build drops no
 * tools: Workspace without a sandbox has no `exec`, and Read only has no write tools. A Read
 * only ceiling also holds calls to the fixed read-only tool allowlist, so its reads stay in the
 * root and it cannot write or run commands.
 */
export function readPolicyPermissionCeiling(
  admittedRunContext: Pick<AdmittedRunContext, "executionGrant"> | undefined,
): SessionPermissionMode | undefined {
  return admittedRunContext?.executionGrant?.permissionCeiling ? "guarded" : undefined;
}

export function readRunExecutionGrant(params: {
  preparedRunAdmission?: PreparedAgentRunAdmission;
  admittedRunContext?: AdmittedRunContext;
}): ExecutionGrant | undefined {
  return params.admittedRunContext?.executionGrant ?? params.preparedRunAdmission?.executionGrant;
}

export type { AdmittedRunOperatorAuthority } from "./admitted-run-operator-authority.types.js";

const operatorAuthorityIssuers = resolveGlobalSingleton(
  Symbol.for("openclaw.admittedRunOperatorAuthority.issuers"),
  () => new WeakSet<object>(),
);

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
      ? snapshotTunnelPrincipal(source.openclawIdPrincipal)
      : undefined,
    openclawIdDeviceId: source.openclawIdDeviceId,
    device: source.device && Object.freeze({ ...source.device }),
    deviceScopeCeiling: source.deviceScopeCeiling && Object.freeze([...source.deviceScopeCeiling]),
    authPolicy: source.authPolicy && Object.freeze({ ...source.authPolicy }),
    roleOnly: source.roleOnly,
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
          ...(source.channelRecoverySource.sender && {
            sender: Object.freeze({ ...source.channelRecoverySource.sender }),
          }),
        })
      : undefined,
    channelOwner: source.channelOwner && Object.freeze({ ...source.channelOwner }),
    localOwner: source.localOwner,
    scopes: Object.freeze([...source.scopes]),
    grant: source.grant,
    originStartGrant: source.originStartGrant,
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

export function assertOperatorModelAllowed(
  authority: AdmittedRunOperatorAuthority | undefined,
  model: OperatorModelSelection | undefined,
): void {
  createOperatorModelSelectionAssertion(authority, model)();
}

export function assertModelPolicy(
  policy: AdmittedRunOperatorAuthority["modelPolicy"],
  model: OperatorModelSelection | undefined,
): void {
  if (policy && (!model || !policy.allows(model))) {
    throw new Error(
      "Your operator role cannot use this model. Choose an allowed model or ask a gateway administrator to update your role's model policy.",
    );
  }
}

export function createOperatorModelSelectionAssertion(
  authority: AdmittedRunOperatorAuthority | undefined,
  model: OperatorModelSelection | undefined,
): SessionSourceAssertion {
  return composeSessionSourceAssertion([], () => {
    if (!authority) {
      return;
    }
    assertAdmittedRunOperatorAuthority(authority);
    assertModelPolicy(authority.modelPolicy, model);
    assertOperatorAccessProgramAllowed(authority, model?.cyberAccessProgram);
  });
}

function assertAccessProgramPolicy(
  authority: OperatorAccessProgramPolicy,
  program: CyberAccessProgram | undefined,
  context?: "model-change",
): void {
  if (program && !isOperatorAccessProgramAllowed(authority, program)) {
    const level = accessProgramLabels[program];
    throw new OperatorAccessProgramDeniedError(
      context === "model-change"
        ? `Changing the model would keep this session’s ${level} access, which your role doesn’t allow. The model picker can switch the session to Standard when you choose a compatible model. If none is available, ask an admin to grant you ${level}.`
        : `Your role doesn’t allow ${level}. Choose Standard, or ask an admin to grant you ${level}.`,
    );
  }
}

export function assertOperatorAccessProgramAllowed(
  authority: AdmittedRunOperatorAuthority | undefined,
  program: CyberAccessProgram | undefined,
  context?: "model-change",
): void {
  if (!authority) {
    return;
  }
  assertAdmittedRunOperatorAuthority(authority);
  assertAccessProgramPolicy(authority, program, context);
}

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

export function readRunOperatorAuthority(params: {
  preparedRunAdmission?: PreparedAgentRunAdmission;
  admittedRunContext?: AdmittedRunContext;
}): AdmittedRunOperatorAuthority | undefined {
  return (
    readAdmittedRunOperatorAuthority(params.admittedRunContext) ??
    readPreparedRunOperatorAuthority(params.preparedRunAdmission)
  );
}

type RunAdmissionReference = Parameters<typeof readRunOperatorAuthority>[0];

export function readRunAccessProgramPolicy(
  params: RunAdmissionReference,
): OperatorAccessProgramPolicy | undefined {
  return (
    readRunOperatorAuthority(params) ??
    readScheduledRunAccessPolicy(params.admittedRunContext ?? params.preparedRunAdmission)
  );
}

export function assertRunModelAllowed(
  params: RunAdmissionReference,
  model: OperatorModelSelection | undefined,
): void {
  const authority = readRunOperatorAuthority(params);
  if (authority) {
    assertOperatorModelAllowed(authority, model);
  } else {
    assertModelPolicy(readRunAccessProgramPolicy(params)?.modelPolicy, model);
  }
}

export function assertRunAccessProgramAllowed(
  params: RunAdmissionReference,
  program: CyberAccessProgram | undefined,
): void {
  const authority = readRunOperatorAuthority(params);
  if (authority) {
    assertOperatorAccessProgramAllowed(authority, program);
    return;
  }
  const policy = readRunAccessProgramPolicy(params);
  if (policy) {
    assertAccessProgramPolicy(policy, program);
  }
}

export type PreparedAgentRunAdmission = Readonly<{
  operationalRunInstance: OperationalRunInstanceRef;
  admit: (
    runtimeKind: ExecutionIdentityAdmissionFacts["runtime"]["kind"],
    runtimeInstanceId?: string,
  ) => Promise<AdmittedRunContext>;
  assertSourceCurrent: () => void;
  assertCurrent: () => void;
  readOperatorAuthority?: () => AdmittedRunOperatorAuthority | undefined;
  executionGrant?: ExecutionGrant;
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
      return Promise.reject(createInactiveAdmittedRunError(params.admittedRunContext));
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

export function getAdmittedRunDelegatedAuthority(
  context: AdmittedRunContext,
): AgentRunDelegatedAuthority | undefined {
  const lease = delegatedAuthorityLeases.get(context);
  return lease && !lease.foregroundClosed && validateAgentRunDelegatedAuthority(lease.authority)
    ? lease.authority
    : undefined;
}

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
    throw createInactiveAdmittedRunError(context);
  }
  return operatorAuthority;
}

export function readPreparedRunOperatorAuthority(
  prepared: PreparedAgentRunAdmission | undefined,
): AdmittedRunOperatorAuthority | undefined {
  const authority = prepared?.readOperatorAuthority?.();
  if (authority !== undefined) {
    assertAdmittedRunOperatorAuthority(authority);
  }
  return authority;
}

export function getAdmittedRunSource(
  authority: AgentRunDelegatedAuthority | undefined,
): AdmittedRunContext["admissionSource"] {
  const context = authority && admittedContextsByAuthority.get(authority);
  return context && getAdmittedRunDelegatedAuthority(context) === authority
    ? context.admissionSource
    : undefined;
}

export function getAdmittedRunOperatorProfileId(
  authority: AgentRunDelegatedAuthority,
): string | undefined {
  const context = admittedContextsByAuthority.get(authority);
  if (!context || getAdmittedRunDelegatedAuthority(context) !== authority) {
    return undefined;
  }
  return readAdmittedRunOperatorAuthority(context)?.profileId;
}

class InactiveAdmittedRunError extends Error {
  constructor(
    options?: ErrorOptions,
    message = "This agent run is no longer active. Start a new turn to retry.",
  ) {
    super(message, options);
  }
}

export function createInactiveAdmittedRunError(context: AdmittedRunContext, message?: string) {
  const lease = delegatedAuthorityLeases.get(context);
  return new InactiveAdmittedRunError(
    lease && readAgentRunDelegatedAuthorityFailure(lease.authority),
    message,
  );
}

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
    throw new InactiveAdmittedRunError(readAgentRunDelegatedAuthorityFailure(authority));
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

export function prepareAgentRunAdmission(params: {
  cfg: OpenClawConfig;
  admissionSource?: AdmittedRunContext["admissionSource"];
  facts: Omit<ExecutionIdentityAdmissionFacts, "runtime">;
  operationalRunInstance: OperationalRunInstanceRef;
  onAdmitted?: (context: AdmittedRunContext) => void | Promise<void>;
  assertSourceCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  executionGrant?: ExecutionGrant;
}): PreparedAgentRunAdmission {
  const operationalRunInstance = params.operationalRunInstance;
  const executionGrant = params.executionGrant && Object.freeze({ ...params.executionGrant });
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
            sourceFailure = new InactiveAdmittedRunError({ cause: error });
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
    executionGrant,
    assertCurrent: () => {
      assertPreparationOpen();
      if (!admittedContext) {
        return;
      }
      const assertActive = resolveAdmittedRunActiveAssertion(admittedContext);
      if (!assertActive) {
        throw createInactiveAdmittedRunError(admittedContext);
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
            executionGrant,
            facts,
            operationalRunInstance,
            runtimeInstanceId: admittedRuntimeInstanceId,
          });
          bindAdmittedRunDelegatedAuthority(context, assertSourceCurrent, operatorAuthority);
          admittedContext = context;
          try {
            await params.onAdmitted?.(context);
            if (closed || !getAdmittedRunDelegatedAuthority(context)) {
              throw createInactiveAdmittedRunError(
                context,
                "prepared execution authority closed during admission",
              );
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
    throw createInactiveAdmittedRunError(admitted);
  }
  return admitted;
}

function admitPreparedAgentRun(params: {
  cfg: OpenClawConfig;
  admissionSource?: AdmittedRunContext["admissionSource"];
  executionGrant?: ExecutionGrant;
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
    ...(params.executionGrant ? { executionGrant: params.executionGrant } : {}),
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
