import { selectBySessionId } from "../config/sessions/session-entry-view.js";
import { notifyGatewayWorkMetricsChanged } from "../infra/gateway-work-metrics-events.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  sessionControllerOperationState,
  type ReplyOperation,
  type SessionControllerEntry,
  type SessionControllerMailboxClaim,
  type SessionControllerOperation,
} from "./session-controller.contracts.js";
import { controllerEntryByOperation, sessionControllers } from "./session-controller.storage.js";

type BackgroundOperation = {
  run: Readonly<{ runId: string; label: string; replyToId?: string }>;
  live?: {
    operation: SessionControllerOperation;
    backendRunId?: string;
    text: string;
    attachment: SessionControllerEntry["attachment"];
    claim?: SessionControllerMailboxClaim;
  };
};

const background = resolveGlobalSingleton(
  Symbol.for("openclaw.backgroundSessionOperations"),
  () => new WeakMap<ReplyOperation, BackgroundOperation>(),
);

export function getBackgroundSessionOperation(operation?: ReplyOperation) {
  return operation && background.get(operation)?.run;
}

export function backgroundRequestRunIds(operation?: ReplyOperation) {
  const moved = operation && background.get(operation);
  if (!moved) {
    return [];
  }
  const backend = moved.live?.backendRunId;
  return backend ? [moved.run.runId, backend] : [moved.run.runId];
}

export function* otherBackgroundRequests(operation?: ReplyOperation) {
  const entry = operation && controllerEntryByOperation.get(operation);
  for (const candidate of entry?.lifecycle?.operations ?? []) {
    if (candidate === operation) {
      break;
    }
    const moved = background.get(candidate);
    if (moved?.live && selectBySessionId(candidate, operation?.sessionId)) {
      yield { runIds: backgroundRequestRunIds(candidate), text: moved.live.text };
    }
  }
}

const callIds = new WeakMap<ReplyOperation, Set<string>>();

export function sessionToolCallIds(operation?: ReplyOperation) {
  if (!operation) {
    return undefined;
  }
  let ids = callIds.get(operation);
  if (!ids) {
    const entry = controllerEntryByOperation.get(operation);
    for (const peer of entry?.lifecycle?.operations ?? []) {
      if (background.get(peer)?.live && selectBySessionId(peer, operation.sessionId)) {
        ids = callIds.get(peer);
        if (ids) {
          break;
        }
      }
    }
    ids ??= new Set();
    callIds.set(operation, ids);
  }
  return ids;
}

export function getBackgroundSessionOwner(operation: ReplyOperation) {
  return background.get(operation)?.live;
}

export function getSessionAttachmentOwner(operation: ReplyOperation) {
  const entry = controllerEntryByOperation.get(operation);
  return entry?.active === operation ? entry : getBackgroundSessionOwner(operation);
}

export function getSessionOperationClaim(operation: ReplyOperation) {
  const claim = controllerEntryByOperation.get(operation)?.mailbox?.claim;
  return claim?.operation === operation ? claim : background.get(operation)?.live?.claim;
}

export function currentSessionOperation(operation: ReplyOperation) {
  const entry = controllerEntryByOperation.get(operation);
  if (!entry || sessionControllers.get(entry.id) !== entry) {
    return undefined;
  }
  return entry.active === operation ? entry.active : background.get(operation)?.live?.operation;
}

export function clearBackgroundSessionOperation(operation: ReplyOperation): boolean {
  const moved = background.get(operation);
  if (!moved) {
    return false;
  }
  moved.live = undefined;
  return true;
}

export function wakeSessionForeground(entry: SessionControllerEntry) {
  if (!entry.active) {
    const waiters = entry.waiters;
    entry.waiters = new Set();
    for (const waiter of waiters) {
      waiter.finish(true);
    }
  }
  entry.mailbox?.wake();
}

function foregroundAttempt(operation: ReplyOperation) {
  const entry = controllerEntryByOperation.get(operation);
  const active = entry?.active;
  const attachment = entry?.attachment;
  if (
    !entry ||
    sessionControllers.get(entry.id) !== entry ||
    !active ||
    active !== operation ||
    active[sessionControllerOperationState].phase !== "running" ||
    active.abortSignal.aborted ||
    active.abortFrozen ||
    !attachment ||
    !("handle" in attachment) ||
    attachment.operation !== active ||
    !selectBySessionId(attachment, active.sessionId)
  ) {
    return undefined;
  }
  return { entry, active, attachment };
}

export function canMoveSessionOperationToBackground(operation?: ReplyOperation): boolean {
  return (
    operation !== undefined &&
    foregroundAttempt(operation)?.attachment.handle.canMoveToBackground?.() === true
  );
}

const movingShells = new WeakSet<ReplyOperation>();

export function prepareBackgroundShellMove(operation: ReplyOperation, replyToId?: string) {
  const save = foregroundAttempt(operation)?.attachment.handle.backgroundShellWriter?.();
  if (!save) {
    return undefined;
  }
  return async <T>(move: () => Promise<T>) => {
    if (movingShells.has(operation)) {
      throw new Error("This command is already being moved.");
    }
    movingShells.add(operation);
    try {
      await save(true, replyToId);
      try {
        return await move();
      } finally {
        if (!getBackgroundSessionOperation(operation)) {
          await save(false);
        }
      }
    } finally {
      movingShells.delete(operation);
    }
  };
}

export function moveSessionOperationToBackground(
  operation: ReplyOperation,
  runId: string,
  label: string,
  replyToId?: string,
  text = label,
): boolean {
  const attempt = foregroundAttempt(operation);
  if (!attempt?.attachment.handle.moveToBackground?.()) {
    return false;
  }
  const { entry, active, attachment } = attempt;
  const claim = getSessionOperationClaim(operation);
  background.set(operation, {
    run: { runId, label, replyToId },
    live: {
      operation: active,
      attachment,
      backendRunId: attachment.handle.runId,
      text,
      claim,
    },
  });
  entry.active = undefined;
  entry.attachment = undefined;
  entry.sourceTurnId = undefined;
  if (claim) {
    claim.mailbox.claim = undefined;
  }
  if (entry.mailbox?.dispatch) {
    entry.mailbox.dispatchEnabled = true;
  }
  wakeSessionForeground(entry);
  notifyGatewayWorkMetricsChanged(entry.aliases);
  return true;
}
