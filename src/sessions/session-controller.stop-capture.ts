import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { captureGatewayScopeMatcher } from "../gateway/session-runtime-scope.js";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type {
  CancellableMutation,
  ReplyOperation,
  SessionControllerEntry,
  SessionWorkRun,
} from "./session-controller.contracts.js";
import {
  captureSessionControllerEffects,
  type CapturedSessionControllerEffect,
} from "./session-controller.lifecycle-work.js";
import { hasEarlierWaitingInput } from "./session-controller.mailbox-source.js";
import {
  captureSessionControllerSourceSettlement,
  type SessionControllerInput,
} from "./session-controller.mailbox.js";
import { findSessionControllerEntries, sessionControllers } from "./session-controller.state.js";
import { mutationsByRunId, rpcSourcesByRunId } from "./session-controller.storage.js";
import {
  sessionTargetOwnersMatch,
  captureSessionTarget,
  type SessionTarget,
} from "./session-controller.target.js";

export type SessionControllerStopRunEffect = CapturedSessionControllerEffect & {
  run: SessionWorkRun & { sessionId: string };
};
export type SessionControllerStopEffect =
  | SessionControllerStopRunEffect
  | (CapturedSessionControllerEffect & { run: undefined });

export type SessionControllerStopCapture = Readonly<{
  mutations: readonly CancellableMutation[];
  inputs: readonly SessionControllerInput[];
  queuedInputs: readonly SessionControllerInput[];
  activeInputs: readonly SessionControllerInput[];
  operations: readonly ReplyOperation[];
  effects: readonly SessionControllerStopEffect[];
  selectPendingInputs(): readonly SessionControllerInput[];
  settled: Promise<void>;
}>;

function isStandaloneStopEffect(
  captured: CapturedSessionControllerEffect,
): captured is SessionControllerStopEffect {
  const { effect, run } = captured;
  return (
    !effect.sourceInput &&
    !effect.ref.operation &&
    (!run ||
      (Boolean(run.runId && run.sessionId) &&
        run.controlUiVisible !== false &&
        !rpcSourcesByRunId.has(run.runId)))
  );
}

export function isPreparingAgentInput(input: SessionControllerInput): boolean {
  if (input.phase !== "preparing" || input.custody.enqueued || hasEarlierWaitingInput(input)) {
    return false;
  }
  const active = input.mailbox.owner.active;
  if (active && active !== input.claim?.operation) {
    return false;
  }
  const writer = input.mailbox.claim;
  if (writer && writer !== input.claim && !writer.released && !writer.operation?.result) {
    return false;
  }
  for (const effect of input.mailbox.owner.lifecycle?.effects ?? []) {
    if (
      effect.sourceInput === input &&
      effect.producer === "agent-rpc" &&
      effect.phase === "acquired"
    ) {
      return true;
    }
  }
  return false;
}

export function inputMatchesStopIncarnation(
  input: SessionControllerInput,
  incarnation?: string,
): boolean {
  if (incarnation === undefined) {
    return true;
  }
  const operation = input.claim?.operation;
  if (operation) {
    return operation.hasOwnedSessionId(incarnation);
  }
  return (
    (input.sourceSessionId ?? input.source?.run.sessionId ?? input.target?.incarnation) ===
    incarnation
  );
}

export function getMutationTargetForGateway(
  runId: string,
  resolveGatewayContext: GatewayContextResolver | undefined,
): SessionTarget | undefined {
  const mutation = mutationsByRunId.get(runId);
  return mutation &&
    mutation.targets.length === 1 &&
    captureGatewayScopeMatcher(resolveGatewayContext)(mutation)
    ? mutation.targets[0]
    : undefined;
}

export function selectSessionStopMutations(params: {
  owners: Iterable<SessionControllerEntry>;
  target: SessionTarget;
  matchesGateway: (owner: object) => boolean;
  incarnation?: string;
}) {
  const byRun = new Map<string, CancellableMutation>();
  for (const owner of params.owners) {
    for (const { cancellation } of owner.lifecycle?.mutations ?? []) {
      if (
        cancellation &&
        params.matchesGateway(cancellation) &&
        cancellation.targets.some(
          (bound) =>
            sessionTargetOwnersMatch(bound, params.target) &&
            (params.target.incarnation === undefined ||
              params.target.incarnation === bound.incarnation) &&
            (params.incarnation === undefined || params.incarnation === bound.incarnation),
        )
      ) {
        byRun.set(cancellation.runId, cancellation);
      }
    }
  }
  return byRun;
}

export function captureSessionControllerStop(params: {
  mutations?: Iterable<CancellableMutation>;
  mutationIncarnation?: string;
  inputs?: Iterable<SessionControllerInput>;
  operations?: Iterable<ReplyOperation | undefined>;
  effects?: Iterable<CapturedSessionControllerEffect>;
  targets?: Iterable<SessionTarget>;
  pendingCaptures?: Iterable<SessionControllerStopCapture>;
  includeQueued?: boolean;
  includeActive?: boolean;
  resolveGatewayContext?: GatewayContextResolver;
  ownInput?: SessionControllerInput;
}): SessionControllerStopCapture {
  const matchesGateway = Object.hasOwn(params, "resolveGatewayContext")
    ? captureGatewayScopeMatcher(params.resolveGatewayContext)
    : () => true;
  const mutations = new Set([...(params.mutations ?? [])].filter(matchesGateway));
  const inputs = new Set(
    [...(params.inputs ?? [])].filter(
      (input) => matchesGateway(input) && input !== params.ownInput,
    ),
  );
  const directInputs = [...inputs];
  const targets = [...(params.targets ?? [])];
  const pendingCaptures = [...(params.pendingCaptures ?? [])];
  const inheritedInputs = new Set(pendingCaptures.flatMap((capture) => capture.inputs));
  const operations = new Set(
    [...(params.operations ?? [])].filter((operation): operation is ReplyOperation =>
      Boolean(operation && matchesGateway(operation)),
    ),
  );
  const effects = new Map(
    [...(params.effects ?? [])]
      .filter(isStandaloneStopEffect)
      .filter((captured) => matchesGateway(captured.effect))
      .map((captured) => [captured.effect, captured]),
  );
  for (const target of targets) {
    if (params.includeActive !== false) {
      for (const captured of captureSessionControllerEffects({
        target,
        requiredSessionId: target.incarnation,
        ...(Object.hasOwn(params, "resolveGatewayContext")
          ? { resolveGatewayContext: params.resolveGatewayContext }
          : {}),
      })) {
        if (isStandaloneStopEffect(captured)) {
          effects.set(captured.effect, captured);
        }
      }
    }
    const owners = findSessionControllerEntries(target.sessionKey, target);
    const scopedMutations = selectSessionStopMutations({
      owners,
      target,
      matchesGateway,
      incarnation: params.mutationIncarnation,
    });
    for (const cancellation of scopedMutations.values()) {
      if (
        params.includeActive !== false ||
        (cancellation.phase === "queued" && params.includeQueued !== false)
      ) {
        mutations.add(cancellation);
      }
    }
    for (const owner of owners) {
      if (
        params.includeActive !== false &&
        owner.active &&
        matchesGateway(owner.active) &&
        (target.incarnation === undefined || owner.active.hasOwnedSessionId(target.incarnation))
      ) {
        operations.add(owner.active);
      }
      for (const input of owner.mailbox?.entries ?? []) {
        if (
          input.phase === "consumed" ||
          input === params.ownInput ||
          !matchesGateway(input) ||
          !inputMatchesStopIncarnation(input, target.incarnation)
        ) {
          continue;
        }
        const active =
          input.claim !== undefined || input.phase === "injecting" || isPreparingAgentInput(input);
        if (active ? params.includeActive !== false : params.includeQueued !== false) {
          inputs.add(input);
        }
      }
    }
  }
  const sourceByOperation = new Map<ReplyOperation, SessionControllerInput>();
  const queuedInputs: SessionControllerInput[] = [];
  const selectedInputs: SessionControllerInput[] = [];
  for (const input of inputs) {
    const operation = input.claim?.operation;
    if (!operation) {
      if (!input.custody.cancellationRetired && input.phase !== "consumed") {
        if (
          (input.claim && !input.claim.released) ||
          input.phase === "injecting" ||
          isPreparingAgentInput(input)
        ) {
          selectedInputs.push(input);
        } else {
          queuedInputs.push(input);
        }
      }
      continue;
    }
    if (input.custody.cancellationRetired) {
      continue;
    }
    operations.add(operation);
    const prior = sourceByOperation.get(operation);
    if (!prior || prior.sequence < input.sequence) {
      sourceByOperation.set(operation, input);
    }
  }
  const activeInputs = [...selectedInputs, ...sourceByOperation.values()];
  const bareOperations = [...operations].filter((operation) => !sourceByOperation.has(operation));
  const raw = [
    ...[...mutations].map((mutation) => mutation.settled.promise),
    ...[...inputs].map(captureSessionControllerSourceSettlement),
    ...[...operations].map((operation) => operation.ownerSettlement),
    ...[...effects.values()].map((captured) => captured.released),
  ];
  let settled: Promise<void> | undefined;
  const isPending = (input: SessionControllerInput) =>
    !input.claim &&
    !isPreparingAgentInput(input) &&
    input.phase !== "injecting" &&
    input.phase !== "consumed" &&
    !input.custody.cancellationRetired &&
    !input.retirementRequested;
  return Object.freeze({
    mutations: Object.freeze([...mutations]),
    inputs: Object.freeze([...inputs]),
    queuedInputs: Object.freeze(queuedInputs),
    activeInputs: Object.freeze(activeInputs),
    operations: Object.freeze(bareOperations),
    effects: Object.freeze([...effects.values()]),
    selectPendingInputs() {
      if (params.includeQueued === false) {
        return [];
      }
      const pending = new Set(
        targets.length
          ? []
          : directInputs.filter(
              (input) => !inheritedInputs.has(input) && matchesGateway(input) && isPending(input),
            ),
      );
      for (const captured of pendingCaptures) {
        for (const input of captured.selectPendingInputs()) {
          if (matchesGateway(input) && isPending(input)) {
            pending.add(input);
          }
        }
      }
      for (const target of targets) {
        for (const owner of findSessionControllerEntries(target.sessionKey, target)) {
          for (const input of owner.mailbox?.entries ?? []) {
            const agentId = input.source?.run.agentId ?? input.target?.agentId;
            if (
              isPending(input) &&
              matchesGateway(input) &&
              (!target.agentId ||
                (agentId && normalizeAgentId(agentId) === normalizeAgentId(target.agentId))) &&
              inputMatchesStopIncarnation(input, target.incarnation)
            ) {
              pending.add(input);
            }
          }
        }
      }
      if (params.ownInput) {
        pending.delete(params.ownInput);
      }
      return [...pending];
    },
    get settled() {
      if (!settled) {
        settled = Promise.allSettled(raw).then((results) => {
          throwSettledAggregate(results, "Session source cleanup failed");
        });
        void settled.catch(() => {});
      }
      return settled;
    },
  });
}

export function captureSessionControllerStopCandidates(
  params: {
    resolveGatewayContext?: GatewayContextResolver;
  } = {},
) {
  const matchesGateway = Object.hasOwn(params, "resolveGatewayContext")
    ? captureGatewayScopeMatcher(params.resolveGatewayContext)
    : () => true;
  return [...sessionControllers.values()].flatMap((entry) => {
    const resources = new Map<
      string | undefined,
      {
        mutations: CancellableMutation[];
        inputs: SessionControllerInput[];
        operations: ReplyOperation[];
        effects: SessionControllerStopEffect[];
      }
    >();
    const group = (agentId: string | undefined) => {
      const captured = resources.get(agentId) ?? {
        mutations: [],
        inputs: [],
        operations: [],
        effects: [],
      };
      resources.set(agentId, captured);
      return captured;
    };
    for (const { cancellation } of entry.lifecycle?.mutations ?? []) {
      if (cancellation && matchesGateway(cancellation)) {
        group(cancellation.targets[0]?.agentId ?? entry.target?.agentId).mutations.push(
          cancellation,
        );
      }
    }
    for (const input of entry.mailbox?.entries ?? []) {
      if (input.phase !== "consumed" && matchesGateway(input)) {
        group(
          input.source?.run.agentId ??
            input.claim?.operation?.agentId ??
            input.target?.agentId ??
            entry.target?.agentId,
        ).inputs.push(input);
      }
    }
    if (entry.active && matchesGateway(entry.active)) {
      group(entry.active.agentId ?? entry.target?.agentId).operations.push(entry.active);
    }
    if (entry.target) {
      for (const captured of captureSessionControllerEffects({ target: entry.target, ...params })) {
        if (isStandaloneStopEffect(captured)) {
          group(captured.run?.agentId ?? entry.target.agentId).effects.push(captured);
        }
      }
    }
    return [...resources].map(([agentId, captured]) => ({
      storeScope: entry.target?.storeScope,
      agentId,
      aliases: new Set(entry.aliases),
      capture: captureSessionControllerStop({
        ...captured,
        ...params,
        targets: entry.target ? [captureSessionTarget({ ...entry.target, agentId })] : [],
      }),
    }));
  });
}
