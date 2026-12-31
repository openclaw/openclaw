import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import {
  isAgentRunDirectAbortReason,
  isAgentRunResetAbortReason,
  isAgentRunRestartAbortReason,
} from "../agents/run-termination.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { GatewayAccessGrantRef } from "../plugins/gateway-access-policy.types.js";
import { AsyncContext } from "../shared/async-context.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createAbortError } from "./abort-signal.js";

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
  sessionAction?: true;
  ownerConnId?: string;
  ownerDeviceId?: string;
  initiatingPersonalOperator?: AdmittedRunOperatorAuthority;
  workerRequester?: StartedWorkRequester;
  controlUiVisible?: boolean;
  turnKind?: "main" | "btw";
};

export type ExecRequestOwner = {
  identity: Readonly<ExecRequestIdentity>;
  readonly turnRunIds: Set<string>;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly pendingProcesses: Map<Promise<void>, Promise<void>>;
  restartResults?: Set<WaitingResult>;
  cleanupUncertain: boolean;
  unansweredUserReply: boolean;
};

type ExecRequestTurn = {
  identity: ExecRequestIdentity;
  owners: readonly ExecRequestOwner[];
  continues: boolean;
};

type WaitingResult = { owners: readonly ExecRequestOwner[]; withhold: () => Promise<void> };

const state = resolveGlobalSingleton(Symbol.for("openclaw.execRequestContext"), () => ({
  context: new AsyncContext<ExecRequestTurn>(Symbol.for("openclaw.execRequestContext.turn")),
  turns: new Set<ExecRequestTurn>(),
  waitingResults: new Set<WaitingResult>(),
}));
const EVENT_OWNERS = Symbol.for("openclaw.execRequestEventOwners");
type OwnedEvent = { [EVENT_OWNERS]?: readonly ExecRequestOwner[] };

export type ExecRequestOwnerRef = Readonly<{
  runId: string;
  sessionKey?: string;
  sessionId?: string;
  ownerDeviceId?: string;
}>;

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

export function matchesExecRequestTurn(
  left: Pick<ExecRequestIdentity, "runId" | "sessionId">,
  right: Pick<ExecRequestIdentity, "runId" | "sessionId">,
): boolean {
  return left.runId === right.runId && left.sessionId === right.sessionId;
}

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

export type ExecRequestCustody = Readonly<OwnedEvent>;

export function createExecRequestOwner(identity: ExecRequestIdentity): ExecRequestOwner {
  const controller = new AbortController();
  return {
    identity: Object.freeze({ ...identity }),
    turnRunIds: new Set(identity.runId ? [identity.runId] : []),
    controller,
    signal: controller.signal,
    pendingProcesses: new Map(),
    cleanupUncertain: false,
    unansweredUserReply: false,
  };
}

export function captureCurrentExecRequestOwners(): readonly ExecRequestOwner[] | undefined {
  return state.context.getStore()?.owners;
}

export function setExecRequestOwnersUnansweredUserReply(
  owners: readonly ExecRequestOwner[] | undefined,
  unanswered: boolean,
): void {
  if (!owners?.length) {
    return;
  }
  for (const owner of owners) {
    owner.unansweredUserReply = unanswered;
  }
}

export function setCurrentExecRequestUnansweredUserReply(unanswered: boolean): void {
  setExecRequestOwnersUnansweredUserReply(captureCurrentExecRequestOwners(), unanswered);
}

export function hasUnansweredUserReplyExecRequestOwner(
  owners: readonly ExecRequestOwner[] | undefined,
): boolean {
  return owners?.some((owner) => owner.unansweredUserReply) === true;
}

function forkExecRequestOwners(
  owners: readonly ExecRequestOwner[] | undefined,
): readonly ExecRequestOwner[] | undefined {
  return owners?.map((owner) => {
    const fork = createExecRequestOwner(owner.identity);
    if (owner.signal.aborted) {
      fork.controller.abort(owner.signal.reason);
    }
    return fork;
  });
}

export function captureExecRequestProcessOwnership(source?: ExecRequestIdentity) {
  const requestOwners =
    (source && readExecRequestOwners(source)) ??
    captureExecRequestOwners({
      runId: source?.runId,
      sessionId: source?.sessionId,
    });
  return (independentService: boolean) => ({
    requestOwners: independentService ? undefined : requestOwners,
    wakeOwners: independentService ? requestOwners : undefined,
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

function matchesExecRequestSession(identity: ExecRequestIdentity, target: ExecRequestIdentity) {
  return (
    (target.sessionKey === undefined || identity.sessionKey === target.sessionKey) &&
    (target.sessionId === undefined || identity.sessionId === target.sessionId) &&
    (target.storePath === undefined ||
      sameSessionTranscriptStorePath(identity.storePath, target.storePath)) &&
    (target.agentId === undefined || identity.agentId === target.agentId)
  );
}

export function execRequestMatches(owner: ExecRequestOwner, target: ExecRequestIdentity): boolean {
  return (
    (target.runId === undefined || owner.turnRunIds.has(target.runId)) &&
    matchesExecRequestSession(owner.identity, target)
  );
}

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

/** Keeps a request stoppable while a result waits for its turn; the process record may be gone. */
export function holdExecRequestOwners(
  owners: readonly ExecRequestOwner[],
  withhold: () => Promise<void>,
  restart?: AbortSignal,
): () => void {
  const result = { owners, withhold };
  state.waitingResults.add(result);
  return () => {
    state.waitingResults.delete(result);
    if (restart?.aborted) {
      for (const owner of owners) {
        owner.restartResults ??= new Set();
        owner.restartResults.add(result);
      }
    }
  };
}

export function waitingExecRequestOwners(): ExecRequestOwner[] {
  return [...state.waitingResults].flatMap(({ owners }) => owners);
}

/** Saves the Stop on each waiting result, so that a restart cannot bring it back. */
export function withholdWaitingResults(stopped: ReadonlySet<ExecRequestOwner>): Promise<void>[] {
  const results = new Set(state.waitingResults);
  for (const owner of stopped) {
    for (const result of owner.restartResults ?? []) {
      results.add(result);
    }
  }
  return [...results]
    .filter(({ owners }) => owners.some((owner) => stopped.has(owner)))
    .map(({ withhold }) => withhold());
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
          matchesExecRequestSession(identity, target);
        const hasBoundActor = Boolean(
          identity.ownerConnId?.trim() || identity.ownerDeviceId?.trim(),
        );
        return owners.filter((owner) => {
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

export function bindExecRequestSessionTarget(
  target: {
    agentId: string;
    sessionKey: string;
    initiatingPersonalOperator?: AdmittedRunOperatorAuthority;
  } & ({ storePath: string; sessionId?: string } | { sessionAction: true }),
): void {
  const active = state.context.getStore();
  if (
    !active ||
    !active.identity.agentId ||
    !active.identity.sessionKey ||
    !matchesExecRequestSession(target, active.identity)
  ) {
    throw new Error("Exec request physical session changed");
  }
  const previous = active.identity;
  for (const turn of state.turns) {
    if (turn.owners === active.owners && matchesExecRequestTurn(turn.identity, previous)) {
      turn.identity = { ...turn.identity, ...target };
    }
  }
  for (const owner of active.owners) {
    owner.identity = Object.freeze({ ...owner.identity, ...target });
  }
}

export function retainExecRequestProcess(
  owners: readonly ExecRequestOwner[] | undefined,
  settlement: Promise<void>,
  restartSettlement = settlement,
): () => void {
  if (!owners?.length) {
    return () => {};
  }
  for (const owner of owners) {
    owner.pendingProcesses.set(settlement, restartSettlement);
  }
  const release = () => {
    for (const owner of owners) {
      owner.pendingProcesses.delete(settlement);
    }
  };
  runInDetachedAsyncContext(() => void settlement.then(release, release));
  return release;
}

const movedRequestOwners = new WeakSet<ExecRequestOwner>();

export function isMovedRequestOwner(owner: ExecRequestOwner): boolean {
  return movedRequestOwners.has(owner);
}

export function createMovedRequestOwner(identity: ExecRequestIdentity): ExecRequestOwner {
  const owner = createExecRequestOwner(identity);
  movedRequestOwners.add(owner);
  return owner;
}

export function forkExecRequestProcess(
  process: object,
  owners: readonly ExecRequestOwner[] | undefined,
): readonly ExecRequestOwner[] | undefined {
  const forked = forkExecRequestOwners(owners);
  for (const owner of forked ?? []) {
    movedRequestOwners.add(owner);
  }
  Object.assign(process, { [EVENT_OWNERS]: forked });
  return forked;
}

export async function withExecRequestTurn<T>(
  params: {
    identity: ExecRequestIdentity;
    owners?: readonly ExecRequestOwner[];
    continues?: boolean;
    abortSignal?: AbortSignal;
  },
  run: () => Promise<T>,
): Promise<T> {
  const outer = state.context.getStore();
  const sameTurn =
    outer &&
    !params.identity.sessionAction &&
    matchesExecRequestTurn(outer.identity, params.identity)
      ? outer
      : undefined;
  const identity = sameTurn?.identity ?? params.identity;
  const inherited = params.owners ?? sameTurn?.owners;
  const owners = inherited?.length ? inherited : [createExecRequestOwner(identity)];
  for (const owner of owners) {
    owner.signal.throwIfAborted();
    if (params.identity.runId) {
      owner.turnRunIds.add(params.identity.runId);
    }
  }
  const turn = {
    identity,
    owners,
    continues: params.continues ?? sameTurn?.continues ?? false,
  };
  const stop = () => {
    const reason: unknown = params.abortSignal?.reason;
    if (isAgentRunResetAbortReason(reason)) {
      return;
    }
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

export function withExecRequestOwners<T extends object>(
  value: T,
  owners: readonly ExecRequestOwner[] | undefined,
): T {
  return owners?.length ? { ...value, [EVENT_OWNERS]: owners } : value;
}

export function readExecRequestOwners(value: object): readonly ExecRequestOwner[] | undefined {
  // SAFETY: withExecRequestOwners is the only symbol writer; JSON input cannot carry it.
  return (value as OwnedEvent)[EVENT_OWNERS];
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
