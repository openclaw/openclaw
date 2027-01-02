import { isAgentRunDirectAbortReason } from "../agents/run-termination.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { getAgentRunLifecycleGeneration } from "../infra/agent-run-registry.js";
import { hasGatewayContextOwner } from "../plugins/runtime/gateway-request-scope.js";
import { isGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { notifyListeners } from "../shared/listeners.js";
import type {
  ReplyOperation,
  Effect,
  Mutation,
  OwnerContext,
  SessionControllerLifecycle,
  SessionWorkRun,
  SessionControllerInput,
  SessionControllerMailboxClaim,
  SessionMutationKind,
} from "./session-controller.contracts.js";
import { getSessionControllerSourceIdentity } from "./session-controller.identity.js";
import {
  findSessionControllerEntries,
  sessionControllers,
  type SessionControllerEntry,
} from "./session-controller.state.js";
import * as controllerStorage from "./session-controller.storage.js";
import {
  sessionTargetOwnersMatch,
  targetFrom,
  type SessionTarget,
} from "./session-controller.target.js";

export function getSessionEffectRun(effect: Effect): SessionWorkRun | undefined {
  const input = effect.sourceInput;
  return (
    effect.run ??
    (input?.protocolRunId !== undefined
      ? { runId: input.protocolRunId, ...getSessionControllerSourceIdentity(input) }
      : undefined)
  );
}

export function resolveSessionEffectAdmission(
  effect: Effect,
  state: SessionControllerLifecycle,
  current: OwnerContext | undefined,
  input?: SessionControllerInput,
): { allowed: boolean; finishingCapturedTurn: boolean; pendingInputBarrier?: Promise<void> } {
  const { entry } = effect;
  const operation = effect.ref.operation;
  const finishingCapturedTurn = Boolean(
    operation &&
    entry.active === operation &&
    state.mutations.some((mutation) => mutation.operations.has(operation)),
  );
  const borrowsMutation = state.mutations.some((mutation) => current?.mutations.has(mutation));
  const preparingSource = Boolean(
    input &&
    input.mailbox.owner === entry &&
    input.phase === "preparing" &&
    !input.retirementRequested &&
    !input.abortSignal.aborted &&
    !state.closures.size,
  );
  const mutation = state.mutations[0];
  return {
    finishingCapturedTurn,
    pendingInputBarrier:
      preparingSource &&
      state.mutations.length === 1 &&
      mutation?.pendingInputBarrier &&
      mutation.targets.some(
        (target) =>
          target.incarnation &&
          target.incarnation === effect.ref.target.incarnation &&
          target.sessionKey === effect.ref.target.sessionKey &&
          sessionTargetOwnersMatch(target, effect.ref.target),
      )
        ? mutation.pendingInputBarrier.promise
        : undefined,
    allowed:
      !state.blocksTurnAdmission ||
      borrowsMutation ||
      finishingCapturedTurn ||
      (preparingSource && !mutation),
  };
}

export function inputMatchesSessionId(input: SessionControllerInput, sessionId?: string): boolean {
  return (
    sessionId === undefined ||
    (input.source?.run.sessionId ?? input.target?.incarnation) === sessionId
  );
}

export function effectMatchesSessionId(effect: Effect, sessionId?: string): boolean {
  const target = effect.ref.target;
  return (
    sessionId === undefined ||
    target.incarnation === sessionId ||
    (!target.incarnation &&
      (effect.run?.sessionId === sessionId ||
        effect.ref.operation?.hasOwnedSessionId(sessionId) === true))
  );
}

export function claimMatchesSessionId(
  claim: SessionControllerMailboxClaim,
  sessionId?: string,
): boolean {
  return (
    sessionId === undefined ||
    (claim.operation
      ? claim.operation.hasOwnedSessionId(sessionId)
      : claim.inputs.some((input) => inputMatchesSessionId(input, sessionId)))
  );
}

function matches(a: SessionTarget, b: SessionTarget): boolean {
  return sessionTargetOwnersMatch(a, b) && a.aliases.some((id) => b.aliases.includes(id));
}
export function observeSessionControllerProtectionReleases(
  scope: string,
  listener: () => void,
): () => void {
  const key = scope.trim();
  const registry = controllerStorage.sessionControllerProtectionReleaseListeners;
  const listeners = registry.get(key) ?? new Set();
  listeners.add(listener);
  registry.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && registry.get(key) === listeners) {
      registry.delete(key);
    }
  };
}
export function notifySessionControllerProtectionReleased(target: SessionTarget): void {
  const listeners = controllerStorage.sessionControllerProtectionReleaseListeners.get(
    target.storeScope,
  );
  if (!listeners?.size) {
    return;
  }
  const protectedIdentities = collectSessionControllerTargets().get(target.storeScope);
  if (target.aliases.some((identity) => !protectedIdentities?.has(identity))) {
    notifyListeners(listeners, undefined);
  }
}
function isRestartRecoverableEffect(effect: Effect): boolean {
  const abortReason = effect.getAbortReason?.() ?? effect.interrupted;
  return (
    (effect.phase === "acquired" || effect.phase === "writer") &&
    (!effect.isSettling?.() || !isAgentRunDirectAbortReason(abortReason))
  );
}
function isRestartRecoverableOperation(operation: ReplyOperation): boolean {
  return !isAgentRunDirectAbortReason(operation.abortSignal.reason);
}
function isRestartRecoverableClaim(claim: SessionControllerMailboxClaim): boolean {
  return (
    !isAgentRunDirectAbortReason(claim.abortController.signal.reason) &&
    (!claim.operation || isRestartRecoverableOperation(claim.operation))
  );
}
export function matchingEntries(target: SessionTarget): SessionControllerEntry[] {
  return findSessionControllerEntries(target.sessionKey, target);
}
export function selectedClaims(target: SessionTarget): SessionControllerMailboxClaim[] {
  return matchingEntries(target).flatMap((entry) =>
    entry.mailbox?.claim ? [entry.mailbox.claim] : [],
  );
}
export function selectedEffects(targets: readonly SessionTarget[]): Set<Effect> {
  return new Set(
    targets.flatMap((target) =>
      matchingEntries(target).flatMap((entry) =>
        [...(entry.lifecycle?.effects ?? [])].filter((effect) =>
          matches(effect.ref.target, target),
        ),
      ),
    ),
  );
}
export function selectedOperations(targets: readonly SessionTarget[]): Set<ReplyOperation> {
  const operations = new Set<ReplyOperation>();
  for (const target of targets) {
    for (const entry of matchingEntries(target)) {
      for (const operation of entry.lifecycle?.operations ?? []) {
        operations.add(operation);
      }
      if (entry.active) {
        operations.add(entry.active);
      }
    }
  }
  return operations;
}
export function* allEffects() {
  for (const entry of sessionControllers.values()) {
    yield* entry.lifecycle?.effects ?? [];
  }
}
function* allMutations(entries: Iterable<SessionControllerEntry> = sessionControllers.values()) {
  const seen = new Set<Mutation>();
  for (const entry of entries) {
    for (const mutation of entry.lifecycle?.mutations ?? []) {
      if (!seen.has(mutation)) {
        seen.add(mutation);
        yield mutation;
      }
    }
  }
}
export function collectSessionControllerTargets(
  owners?: ReadonlySet<object>,
  storeScope?: string,
): Map<string, Set<string>> {
  const entries = storeScope
    ? (controllerStorage.sessionControllerEntriesByStore.get(storeScope) ?? [])
    : sessionControllers.values();
  return collectTargetsFromEntries(entries, owners);
}
function collectTargetsFromEntries(
  entries: Iterable<SessionControllerEntry>,
  owners?: ReadonlySet<object>,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const entry of entries) {
    const effects = [...(entry.lifecycle?.effects ?? [])].filter(
      (effect) =>
        (effect.phase === "acquired" || effect.phase === "writer") &&
        (!owners || owners.has(effect)),
    );
    const targets = [
      ...effects.map((effect) => effect.ref.target),
      ...(entry.mailbox?.claim && entry.target && (!owners || owners.has(entry.mailbox.claim))
        ? [entry.target]
        : []),
      ...((entry.active && (!owners || owners.has(entry.active))) ||
      [...(entry.lifecycle?.operations ?? [])].some((operation) => !owners || owners.has(operation))
        ? (entry.lifecycle?.targets.keys() ?? [])
        : []),
    ];
    for (const target of targets) {
      const identities = result.get(target.storeScope) ?? new Set();
      for (const id of target.aliases) {
        identities.add(id);
      }
      result.set(target.storeScope, identities);
    }
  }
  return result;
}
export function captureGatewaySessionControllerWork(resolveGatewayContext: GatewayContextResolver) {
  const owners = new Set<object>();
  const entries: SessionControllerEntry[] = [];
  for (const entry of sessionControllers.values()) {
    const claim = entry.mailbox?.claim;
    const { active, lifecycle } = entry;
    if (!claim && !active && !lifecycle) {
      continue;
    }
    let hasWork = false;
    for (const effect of lifecycle?.effects ?? []) {
      if (
        isRestartRecoverableEffect(effect) &&
        effect.generation === getAgentRunLifecycleGeneration() &&
        hasGatewayContextOwner(effect, resolveGatewayContext)
      ) {
        owners.add(effect);
        hasWork = true;
      }
    }
    if (
      claim &&
      isRestartRecoverableClaim(claim) &&
      hasGatewayContextOwner(claim, resolveGatewayContext)
    ) {
      owners.add(claim);
      hasWork = true;
    }
    if (
      active &&
      isRestartRecoverableOperation(active) &&
      hasGatewayContextOwner(active, resolveGatewayContext)
    ) {
      owners.add(active);
      hasWork = true;
    }
    for (const operation of lifecycle?.operations ?? []) {
      if (
        operation !== active &&
        isRestartRecoverableOperation(operation) &&
        hasGatewayContextOwner(operation, resolveGatewayContext)
      ) {
        owners.add(operation);
        hasWork = true;
      }
    }
    if (hasWork) {
      entries.push(entry);
    }
  }
  return {
    targets: collectTargetsFromEntries(entries, owners),
    isActive: (params: {
      scope: string;
      sessionKey: string;
      sessionId: string;
      agentId?: string;
    }) => {
      const target = targetFrom({
        scope: params.scope,
        identities: [params.sessionKey, params.sessionId],
        agentId: params.agentId,
      });
      return (
        selectedClaims(target).some(
          (claim) => owners.has(claim) && isRestartRecoverableClaim(claim),
        ) ||
        [...selectedOperations([target])].some(
          (operation) =>
            owners.has(operation) &&
            isRestartRecoverableOperation(operation) &&
            operation.hasOwnedSessionId(params.sessionId),
        ) ||
        [...selectedEffects([target])].some(
          (effect) =>
            owners.has(effect) &&
            isRestartRecoverableEffect(effect) &&
            (effect.ref.target.aliases.length === 1 ||
              target.aliases.every((id) => effect.ref.target.aliases.includes(id))),
        )
      );
    },
  };
}
export function listSessionControllerWorkHolders(): string[] {
  return [...sessionControllers.values()]
    .filter(
      (entry) =>
        entry.active ||
        entry.mailbox?.claim ||
        entry.mailbox?.preparing ||
        // No timer can start a turn while a restart is pending.
        (entry.mailbox?.dispatchEnabled && entry.mailbox.timer && !isGatewayRestartDraining()) ||
        entry.lifecycle?.operations.size ||
        [...(entry.lifecycle?.effects ?? [])].some(
          (effect) => effect.phase === "acquired" || effect.phase === "writer",
        ),
    )
    .map((entry) => entry.target?.sessionKey ?? entry.key);
}
export function getSessionControllerWorkCount(): number {
  return listSessionControllerWorkHolders().length;
}
export function getSessionMutationCount(): number {
  return [...allMutations()].filter((mutation) => mutation.phase === "active").length;
}
export function isSessionMutationActive(
  scope: string,
  identities: Iterable<string | undefined>,
  kinds?: readonly SessionMutationKind[],
): boolean {
  return matchingEntries(targetFrom({ scope, identities })).some((entry) =>
    entry.lifecycle?.mutations.some(
      (mutation) =>
        mutation.phase === "active" &&
        (!kinds || (mutation.kind !== undefined && kinds.includes(mutation.kind))),
    ),
  );
}
export function hasOnlySessionMutationKindActive(
  scope: string,
  identities: Iterable<string | undefined>,
  kind: "compaction" | "read-marker" | "background-result",
): boolean {
  const mutations = matchingEntries(targetFrom({ scope, identities })).flatMap(
    (entry) => entry.lifecycle?.mutations.filter((mutation) => mutation.phase === "active") ?? [],
  );
  return mutations.length > 0 && mutations.every((mutation) => mutation.kind === kind);
}
export function collectDeliveryFencingMutationKinds(
  scope: string,
  identities: Iterable<string | undefined>,
): Array<SessionMutationKind | "unlabeled"> {
  return matchingEntries(targetFrom({ scope, identities })).flatMap(
    (entry) =>
      entry.lifecycle?.mutations
        .filter((mutation) => mutation.phase === "active" && mutation.kind !== "background-result")
        .map((mutation) => mutation.kind ?? "unlabeled") ?? [],
  );
}
export function collectSessionMutationIdentities(scope: string): string[] {
  const normalizedScope = scope.trim();
  return [
    ...new Set(
      [
        ...allMutations(
          controllerStorage.sessionControllerEntriesByStore.get(normalizedScope) ?? [],
        ),
      ]
        .filter((mutation) => mutation.phase === "active")
        .flatMap((mutation) =>
          mutation.targets
            .filter((target) => target.storeScope === normalizedScope)
            .flatMap((target) => target.aliases),
        ),
    ),
  ].toSorted();
}

export function selectSessionControllerInterruptionOwners(
  target: SessionTarget,
  current: OwnerContext | undefined,
  params: { requiredSessionId?: string; admissionsOnly?: boolean },
) {
  const effects = [...selectedEffects([target])].filter(
    (effect) =>
      effectMatchesSessionId(effect, params.requiredSessionId) &&
      !current?.effects.has(effect) &&
      (!current?.operation || effect.ref.operation !== current.operation),
  );
  const operations = [...selectedOperations([target])].filter(
    (operation) =>
      !params.admissionsOnly &&
      operation !== current?.operation &&
      (params.requiredSessionId === undefined ||
        operation.hasOwnedSessionId(params.requiredSessionId)),
  );
  const claims = selectedClaims(target).filter(
    (claim) =>
      (!params.admissionsOnly || !claim.operation) &&
      claimMatchesSessionId(claim, params.requiredSessionId) &&
      claim !== current?.claim &&
      (!current?.operation || claim.operation !== current.operation),
  );
  const sources = matchingEntries(target).flatMap((entry) =>
    (entry.mailbox?.entries ?? []).filter(
      (input) =>
        !input.claim &&
        input !== current?.sourceInput &&
        inputMatchesSessionId(input, params.requiredSessionId) &&
        Boolean(input.custody.work?.size),
    ),
  );
  return { effects, operations, claims, sources };
}
