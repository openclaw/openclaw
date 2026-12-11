import { randomUUID } from "node:crypto";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import {
  isAgentRunDirectAbortReason,
  isAgentRunRestartAbortReason,
} from "../agents/run-termination.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { GatewayAccessGrantRef } from "../plugins/gateway-access-policy.types.js";
import type { PluginJsonValue } from "../plugins/host-hook-json.js";
import { ownerContext } from "../sessions/session-controller.owner-context.js";
import { AsyncContext } from "../shared/async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createAbortError } from "./abort-signal.js";

/** Frozen admission facts for the membership writer; never worker-side authority. */
export type SessionWriteStartFacts = Readonly<{
  scopes: readonly string[];
  sessions?: Pick<
    import("../config/types.gateway.js").GatewayOperatorRoleDefinition["sessions"],
    "others" | "maxInvitedAccess"
  >;
  principalKind?: "owner" | "member" | "node";
  admittedSend: boolean;
}>;
export type StartedWorkRequester = Readonly<{
  profileId: string;
  gatewayAccessGrant?: GatewayAccessGrantRef | null;
  sessionWrite?: SessionWriteStartFacts;
}>;
export type OperatorStartedWorkSelector =
  | { profileId: string; gatewayAccessGrant?: never }
  | { profileId?: never; gatewayAccessGrant: GatewayAccessGrantRef };

/** Compare only source facts retained when work was admitted. */
export function matchesOperatorStartedWork(
  selected: OperatorStartedWorkSelector,
  requester?: Partial<StartedWorkRequester>,
): boolean {
  return selected.gatewayAccessGrant
    ? requester?.gatewayAccessGrant?.pluginId === selected.gatewayAccessGrant.pluginId &&
        requester.gatewayAccessGrant.grantId === selected.gatewayAccessGrant.grantId
    : requester?.profileId === selected.profileId;
}

export type ExecRequestIdentity = {
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  storePath?: string;
  ownerConnId?: string;
  ownerDeviceId?: string;
  /** Original host-issued person follows request custody after its foreground source retires. */
  initiatingPersonalOperator?: AdmittedRunOperatorAuthority;
  /** Minimal source fact carried by a current Gateway-owned remote worker assignment. */
  workerRequester?: StartedWorkRequester;
  controlUiVisible?: boolean;
  turnKind?: "main" | "btw";
};

/** Process-local ownership of ordinary commands, independent of a disposable tool call. */
export type ExecRequestOwner = {
  identity: Readonly<ExecRequestIdentity>;
  readonly turnRunIds: Set<string>;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  /** Physical settlement for Stop, with an optional earlier restart handoff. */
  readonly pendingProcesses: Map<Promise<void>, Promise<void>>;
  cleanupUncertain: boolean;
};

export type ExecRequestWorkerTarget = Readonly<{
  requester?: StartedWorkRequester;
  runId: string;
  placement: Readonly<
    Pick<
      import("../gateway/worker-environments/placement-record.js").WorkerSessionPlacementRecord,
      | "state"
      | "generation"
      | "environmentId"
      | "activeOwnerEpoch"
      | "sessionId"
      | "agentId"
      | "sessionKey"
    >
  >;
}>;

export type ExecRequestAccessLossLineage = {
  readonly remoteTargets: Map<string, ExecRequestWorkerTarget>;
  readonly owners: Set<WeakRef<ExecRequestOwner>>;
  readonly facts: Map<object, Map<string, PluginJsonValue>>;
};

type ExecRequestTurn = {
  identity: ExecRequestIdentity;
  owners: readonly ExecRequestOwner[];
  /** The owners came from another request's events, such as a background exec completion. */
  continues: boolean;
};

const state = resolveGlobalSingleton(Symbol.for("openclaw.execRequestContext"), () => ({
  context: new AsyncContext<ExecRequestTurn>(Symbol.for("openclaw.execRequestContext.turn")),
  turns: new Set<ExecRequestTurn>(),
  lineages: new WeakMap<ExecRequestOwner, ExecRequestAccessLossLineage>(),
}));
const EVENT_OWNERS = Symbol.for("openclaw.execRequestEventOwners");
type OwnedEvent = { [EVENT_OWNERS]?: readonly ExecRequestOwner[] };

/** Public projection of an exec request's starting turn. */
export type ExecRequestOwnerRef = Readonly<{
  runId: string;
  sessionKey?: string;
  sessionId?: string;
  ownerDeviceId?: string;
}>;

/**
 * Starting turns of the commands the current run continues, such as a background exec
 * completion. A run that owns only its own request continues nothing.
 */
export function readInheritedExecRequestOwners(): readonly ExecRequestOwnerRef[] | undefined {
  const turn = state.context.getStore();
  if (!turn?.continues) {
    return undefined;
  }
  const refs = turn.owners.flatMap(({ identity }) =>
    identity.runId
      ? [
          Object.freeze({
            runId: identity.runId,
            ...(identity.sessionKey ? { sessionKey: identity.sessionKey } : {}),
            ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
            ...(identity.ownerDeviceId ? { ownerDeviceId: identity.ownerDeviceId } : {}),
          }),
        ]
      : [],
  );
  return refs.length ? Object.freeze(refs) : undefined;
}

/** Compare a process origin inside its custody owner, including the original transcript. */
export function matchesExecRequestTurn(
  left: Pick<ExecRequestIdentity, "runId" | "sessionId">,
  right: Pick<ExecRequestIdentity, "runId" | "sessionId">,
): boolean {
  return left.runId === right.runId && left.sessionId === right.sessionId;
}

/** Restore only the minting request's process ownership across later host callbacks. */
export function bindExecRequestTurn(
  identity: ExecRequestIdentity,
): (<T>(run: () => Promise<T>) => Promise<T>) | undefined {
  const turn = state.context.getStore();
  if (!turn || !matchesExecRequestTurn(turn.identity, identity)) {
    return undefined;
  }
  return (run) =>
    withExecRequestTurn(
      { identity: turn.identity, owners: turn.owners, continues: turn.continues },
      run,
    );
}

/** Opaque request ancestry retained by work admitted through a host capability. */
export type ExecRequestCustody = Readonly<OwnedEvent>;

function createExecRequestOwner(
  identity: ExecRequestIdentity,
  accessLossLineage: ExecRequestAccessLossLineage = {
    owners: new Set(),
    facts: new Map(),
    remoteTargets: new Map(),
  },
): ExecRequestOwner {
  const controller = new AbortController();
  const owner: ExecRequestOwner = {
    identity: Object.freeze({ ...identity }),
    turnRunIds: new Set(identity.runId ? [identity.runId] : []),
    controller,
    signal: controller.signal,
    pendingProcesses: new Map(),
    cleanupUncertain: false,
  };
  state.lineages.set(owner, accessLossLineage);
  accessLossLineage.owners.add(new WeakRef(owner));
  return owner;
}

export function getExecRequestAccessLossLineage(
  owner: ExecRequestOwner,
): ExecRequestAccessLossLineage {
  let lineage = state.lineages.get(owner);
  if (!lineage) {
    lineage = { owners: new Set([new WeakRef(owner)]), facts: new Map(), remoteTargets: new Map() };
    state.lineages.set(owner, lineage);
  }
  return lineage;
}

export function currentExecRequestOwners(): readonly ExecRequestOwner[] | undefined {
  return state.context.getStore()?.owners;
}

export function captureExecRequestContext(): <T>(run: () => T) => T {
  const turn = state.context.getStore();
  return turn ? (run) => state.context.run(turn, run) : (run) => run();
}

export function withExecRequestInvocation<T>(
  identity: ExecRequestIdentity,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (state.context.getStore()) {
    return run();
  }
  return withExecRequestTurn(
    { identity: { ...identity, runId: identity.runId ?? randomUUID() }, abortSignal: signal },
    run,
  );
}

/** Explicit services retain their requester with a lifetime independent of ordinary Stop. */
export function forkExecRequestOwners(
  owners: readonly ExecRequestOwner[] | undefined,
): readonly ExecRequestOwner[] | undefined {
  return owners?.map((owner) => {
    const fork = createExecRequestOwner(owner.identity, getExecRequestAccessLossLineage(owner));
    if (owner.signal.aborted) {
      fork.controller.abort(owner.signal.reason);
    }
    return fork;
  });
}

/** Capture at tool construction; explicit services fork the original access-loss lifetime. */
export function captureExecRequestProcessOwnership(source?: ExecRequestIdentity) {
  const requestOwners =
    (source && readExecRequestOwners(source)) ??
    captureExecRequestOwners({
      runId: source?.runId,
      sessionId: source?.sessionId,
    });
  return (independentService: boolean) => ({
    requestOwners: independentService ? undefined : requestOwners,
    independentService,
    accessLossOwners: independentService ? forkExecRequestOwners(requestOwners) : undefined,
  });
}

export function cancelExecRequestOwners(
  owners: readonly ExecRequestOwner[],
  reason: unknown = createAbortError("The request that owns this command was stopped"),
): void {
  for (const owner of owners) {
    owner.controller.abort(reason);
  }
}

export function execRequestMatches(owner: ExecRequestOwner, target: ExecRequestIdentity): boolean {
  return (
    (target.runId === undefined || owner.turnRunIds.has(target.runId)) &&
    (target.sessionKey === undefined || owner.identity.sessionKey === target.sessionKey) &&
    (target.sessionId === undefined || owner.identity.sessionId === target.sessionId) &&
    (target.storePath === undefined ||
      sameSessionTranscriptStorePath(owner.identity.storePath, target.storePath)) &&
    (target.agentId === undefined || owner.identity.agentId === target.agentId)
  );
}

/** Capture at tool construction: Code Mode invokes the bound tool from a later callback. */
export function captureExecRequestOwners(
  identity: ExecRequestIdentity,
): readonly ExecRequestOwner[] | undefined {
  const turn = state.context.getStore();
  return turn && matchesExecRequestTurn(turn.identity, identity) ? turn.owners : undefined;
}

export function captureExecRequestCustody(
  identity: ExecRequestIdentity,
): ExecRequestCustody | undefined {
  const owners = captureExecRequestOwners(identity);
  return owners?.length ? Object.freeze({ [EVENT_OWNERS]: Object.freeze([...owners]) }) : undefined;
}

/** Selection retains owner references, including their admitted continuation aliases. */
export function captureExecRequestCustodySelection(
  owners: readonly ExecRequestOwner[],
  origin?: {
    target: ExecRequestIdentity;
    acceptsRequest: (identity: Readonly<ExecRequestIdentity>) => boolean;
  },
): (custody: ExecRequestCustody | undefined) => boolean {
  const selected = new Set(owners);
  return (custody) =>
    custody?.[EVENT_OWNERS]?.some(
      (owner) =>
        selected.has(owner) ||
        Boolean(
          origin &&
          execRequestMatches(owner, origin.target) &&
          origin.acceptsRequest(owner.identity),
        ),
    ) === true;
}

export function activeExecRequestOwners(
  target: ExecRequestIdentity,
  accept: (identity: ExecRequestIdentity) => boolean,
): ExecRequestOwner[] {
  return Array.from(
    new Set(
      [...state.turns].flatMap(({ identity, owners }) => {
        const active =
          (target.runId === undefined || identity.runId === target.runId) &&
          (target.sessionKey === undefined || identity.sessionKey === target.sessionKey) &&
          (target.sessionId === undefined || identity.sessionId === target.sessionId) &&
          (target.storePath === undefined ||
            sameSessionTranscriptStorePath(identity.storePath, target.storePath)) &&
          (target.agentId === undefined || identity.agentId === target.agentId);
        const hasBoundActor = Boolean(
          identity.ownerConnId?.trim() || identity.ownerDeviceId?.trim(),
        );
        return owners.filter((owner) => {
          // An admitted current actor may stop its continuation. An unbound wake
          // inherits the request's actor and protections at its current location.
          const current = hasBoundActor ? identity : { ...owner.identity, ...identity };
          return (
            (active && accept(current)) ||
            (execRequestMatches(owner, target) && accept(owner.identity))
          );
        });
      }),
    ),
  );
}

/** Only the accepted session binding or compaction owner updates request identity. */
export function adoptExecRequestSession(params: {
  runId: string;
  previousSessionId: string;
  sessionId: string;
}): void {
  const active = state.context.getStore();
  if (
    active?.identity.runId !== params.runId ||
    active.identity.sessionId !== params.previousSessionId
  ) {
    return;
  }
  for (const turn of state.turns) {
    if (
      turn.owners === active.owners &&
      turn.identity.runId === params.runId &&
      turn.identity.sessionId === params.previousSessionId
    ) {
      turn.identity = { ...turn.identity, sessionId: params.sessionId };
    }
  }
  for (const owner of active.owners) {
    if (owner.identity.sessionId === params.previousSessionId) {
      owner.identity = Object.freeze({ ...owner.identity, sessionId: params.sessionId });
    }
  }
}

/** Native process finalization owns settlement; normal turn completion does not join it. */
export function retainExecRequestProcess(
  owners: readonly ExecRequestOwner[] | undefined,
  settlement: Promise<void>,
  restartSettlement = settlement,
): void {
  if (!owners?.length) {
    return;
  }
  for (const owner of owners) {
    owner.pendingProcesses.set(settlement, restartSettlement);
  }
  const release = () => {
    for (const owner of owners) {
      owner.pendingProcesses.delete(settlement);
    }
  };
  void settlement.then(release, release);
}

/** A continuation inherits only its selected events; ordinary human turns start fresh. */
export async function withExecRequestTurn<T>(
  params: {
    identity: ExecRequestIdentity;
    owners?: readonly ExecRequestOwner[];
    /** The owners came from another request's events; hooks then report them as ancestry. */
    continues?: boolean;
    abortSignal?: AbortSignal;
    bindCustody?: (custody: ExecRequestCustody) => void;
  },
  run: () => Promise<T>,
): Promise<T> {
  const outer = state.context.getStore();
  const sameTurn =
    outer && matchesExecRequestTurn(outer.identity, params.identity) ? outer : undefined;
  const identity = sameTurn?.identity ?? params.identity;
  const inherited = params.owners ?? sameTurn?.owners;
  const owners = inherited?.length ? inherited : [createExecRequestOwner(identity)];
  for (const owner of owners) {
    owner.signal.throwIfAborted();
    if (params.identity.runId) {
      owner.turnRunIds.add(params.identity.runId);
    }
  }
  const custody = Object.freeze({ [EVENT_OWNERS]: Object.freeze([...owners]) });
  params.bindCustody?.(custody);
  const source = ownerContext.getStore()?.sourceInput?.sourceAdapter;
  if (source) {
    bindExecRequestCustody(source, custody);
  }
  const turn = {
    identity,
    owners,
    continues: params.continues ?? sameTurn?.continues ?? false,
  };
  const stop = () => {
    // Restart interrupts ordinary commands with their run, overlapping their cleanup grace.
    // Handler retirement and inherited event cancellation preserve other owners.
    const reason: unknown = params.abortSignal?.reason;
    if (isAgentRunRestartAbortReason(reason)) {
      cancelExecRequestOwners(owners, reason);
    } else if (isAgentRunDirectAbortReason(reason)) {
      cancelExecRequestOwners(owners);
    }
  };
  state.turns.add(turn);
  params.abortSignal?.addEventListener("abort", stop, { once: true });
  if (params.abortSignal?.aborted) {
    stop();
  }
  try {
    return await state.context.run(turn, run);
  } finally {
    // Accepted cancellation joins physical cleanup before the request can settle.
    try {
      await Promise.all(
        owners.flatMap((owner) =>
          !owner.signal.aborted
            ? []
            : Array.from(
                isAgentRunRestartAbortReason(owner.signal.reason)
                  ? owner.pendingProcesses.values()
                  : owner.pendingProcesses.keys(),
              ),
        ),
      );
    } finally {
      state.turns.delete(turn);
      params.abortSignal?.removeEventListener("abort", stop);
    }
  }
}

/** Enumerable symbol metadata survives internal option/event copies, but never JSON. */
export function withExecRequestOwners<T extends object>(
  value: T,
  owners: readonly ExecRequestOwner[] | undefined,
): T {
  return owners?.length ? { ...value, [EVENT_OWNERS]: owners } : value;
}

export function readExecRequestOwners(value: object): readonly ExecRequestOwner[] | undefined {
  return (value as OwnedEvent)[EVENT_OWNERS];
}

export function bindExecRequestCustody(value: object, custody: ExecRequestCustody): void {
  Object.defineProperty(value, EVENT_OWNERS, {
    value: custody[EVENT_OWNERS],
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

export function readExecRequestCustody(value: object): ExecRequestCustody | undefined {
  const owners = readExecRequestOwners(value);
  return owners?.length ? Object.freeze({ [EVENT_OWNERS]: owners }) : undefined;
}

export function execRequestAbortSignal(
  owners: readonly ExecRequestOwner[] | undefined,
  signal?: AbortSignal,
): AbortSignal | undefined {
  if (!owners?.length) {
    return signal;
  }
  const signals = owners.map((owner) => owner.signal);
  return AbortSignal.any(signal ? [signal, ...signals] : signals);
}
