import { registerReplyTurnStore, runWithTurnObjectOwner } from "../infra/turn-object-census.js";
import { runWithAsyncStore } from "../shared/async-store.js";
import type {
  ReplyOperation,
  SessionControllerInput,
  SessionControllerMailboxClaim,
} from "./session-controller.contracts.js";
import {
  matchingEntries,
  inputMatchesSessionId,
  selectedClaims,
  selectedEffects,
  selectedOperations,
} from "./session-controller.lifecycle-projections.js";
import { ownerContext } from "./session-controller.owner-context.js";
import { assertSessionControllerOperation } from "./session-controller.state.js";
import { targetFrom, type SessionTarget } from "./session-controller.target.js";

export function withSessionControllerOwner<T>(operation: ReplyOperation, run: () => T): T {
  assertSessionControllerOperation(operation);
  const current = ownerContext.getStore();
  const store = {
    sourceInput: current?.sourceInput,
    operation,
    claim: current?.claim,
    effects: current?.effects ?? new Set(),
    mutations: current?.mutations ?? new Set(),
  };
  registerReplyTurnStore(operation, store);
  return runWithTurnObjectOwner(operation, () => runWithAsyncStore(ownerContext, store, run));
}
export function getCurrentSessionControllerOwner(): ReplyOperation | undefined {
  return ownerContext.getStore()?.operation;
}

export function getCurrentSessionControllerClaim(): SessionControllerMailboxClaim | undefined {
  return ownerContext.getStore()?.claim;
}
export function withSessionControllerClaim<T>(
  claim: SessionControllerMailboxClaim,
  run: () => T,
): T {
  if (
    claim.released ||
    claim.releaseRequested ||
    claim.mailbox.claim !== claim ||
    claim.mailbox.owner.mailbox !== claim.mailbox
  ) {
    throw new Error("Mailbox claim is no longer current");
  }
  const current = ownerContext.getStore();
  const store = {
    sourceInput: current?.sourceInput,
    operation: claim.operation,
    claim,
    effects: current?.effects ?? new Set(),
    mutations: current?.mutations ?? new Set(),
  };
  if (claim.operation) {
    registerReplyTurnStore(claim.operation, store);
    return runWithTurnObjectOwner(claim.operation, () =>
      runWithAsyncStore(ownerContext, store, run),
    );
  }
  return runWithAsyncStore(ownerContext, store, run);
}
export function isCurrentSessionControllerTurnInput(input: SessionControllerInput): boolean {
  const current = ownerContext.getStore();
  if (current?.sourceInput === input) {
    return true;
  }
  const claim = input.claim;
  return Boolean(
    claim &&
    current &&
    (claim === current.claim ||
      (current.operation !== undefined && claim.operation === current.operation)),
  );
}

export function withSessionControllerSource<T>(input: SessionControllerInput, run: () => T): T {
  const current = ownerContext.getStore();
  return runWithAsyncStore(
    ownerContext,
    {
      sourceInput: input,
      operation: current?.operation,
      claim: current?.claim,
      effects: current?.effects ?? new Set(),
      mutations: current?.mutations ?? new Set(),
    },
    run,
  );
}

export function sourceSettlements(
  target: SessionTarget,
  requiredSessionId?: string,
  selection: "all" | "admissions" | "retiring" = "all",
): Promise<void>[] {
  return matchingEntries(target).flatMap(
    (entry) =>
      entry.mailbox?.entries
        .filter(
          (input) =>
            inputMatchesSessionId(input, requiredSessionId) &&
            (selection !== "admissions" || (input.claim !== undefined && !input.claim.operation)) &&
            (selection !== "retiring" || input.retirementRequested) &&
            !isCurrentSessionControllerTurnInput(input),
        )
        .map((input) => input.settlement.promise) ?? [],
  );
}

function hasQueuedInput(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId: string | undefined,
  counts: (input: SessionControllerInput) => boolean,
  collect?: (input: SessionControllerInput) => void,
): boolean {
  let pending = false;
  for (const entry of matchingEntries(targetFrom({ scope, identities, agentId }))) {
    const mailbox = entry.mailbox;
    if (!mailbox) {
      continue;
    }
    if (
      mailbox.droppedCount > 0 &&
      !(mailbox.claim?.summary && mailbox.claim.inputs.some(isCurrentSessionControllerTurnInput))
    ) {
      if (!collect) {
        return true;
      }
      pending = true;
    }
    for (const input of mailbox.entries) {
      if (
        input.phase === "consumed" ||
        isCurrentSessionControllerTurnInput(input) ||
        !counts(input)
      ) {
        continue;
      }
      if (!collect) {
        return true;
      }
      pending = true;
      collect(input);
    }
  }
  return pending;
}

export function hasSessionControllerQueuedWork(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
): boolean {
  return hasQueuedInput(scope, identities, agentId, () => true);
}

export function hasSessionControllerQueuedTurn(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
  isTurn?: (input: SessionControllerInput) => boolean,
  collect?: (input: SessionControllerInput) => void,
): boolean {
  return hasQueuedInput(
    scope,
    identities,
    agentId,
    (input) => {
      if (input.source || isTurn?.(input)) {
        return true;
      }
      return (
        input.phase !== "replying" && !input.resolvingControl && input.taskTurnKind !== "direct"
      );
    },
    collect,
  );
}

export function hasSessionControllerRestartTurn(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
): boolean {
  return matchingEntries(targetFrom({ scope, identities, agentId })).some((entry) =>
    entry.mailbox?.entries.some((input) => {
      const provenance = input.source?.run.inputProvenance;
      return (
        provenance?.kind === "internal_system" &&
        provenance.sourceTool === "restart" &&
        input.phase !== "consumed" &&
        !input.retirementRequested &&
        !input.abortSignal.aborted &&
        !input.claim?.operation?.abortSignal.aborted
      );
    }),
  );
}

export function isCompetingSessionControllerWorkActive(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
): boolean {
  const target = targetFrom({ scope, identities, agentId });
  const current = ownerContext.getStore();
  return (
    selectedClaims(target).some(
      (claim) =>
        claim !== current?.claim && (!current?.operation || claim.operation !== current.operation),
    ) ||
    [...selectedOperations([target])].some((operation) => operation !== current?.operation) ||
    [...selectedEffects([target])].some(
      (effect) =>
        (effect.phase === "acquired" || effect.phase === "writer") && !current?.effects.has(effect),
    )
  );
}
