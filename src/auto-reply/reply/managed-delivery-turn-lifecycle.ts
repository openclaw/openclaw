// Turn-adoption lifecycle for a turn that carries managed (adoption-scoped)
// system-event deliveries, e.g. continuation returns.
//
// Adoption settles (acks) the deliveries. A turn that ends without adopting them
// returns the consumed events to the head of the queue, in their original order:
// otherwise a row waits for its adoption claim's lease to lapse and the pending
// sweep to replay it. That covers abandonment, settlement without adoption, and an
// immediate run that returns before onAdopted without being handed to the followup
// queue.
import type { TurnAdoptionLifecycle } from "../get-reply-options.types.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import {
  settleManagedSystemEventsAfterTurnAdoption,
  type PreparedManagedSystemEventDelivery,
} from "./session-system-event-adoption.js";
import { getReplySystemEventContext } from "./system-event-session-key.js";

type ManagedDeliveryTurnLifecycle = {
  lifecycle: TurnAdoptionLifecycle | undefined;
  /** Call once the immediate run returns: restores unless adopted or handed off. */
  restoreIfNotHandedOff: () => void | Promise<void>;
};

function composeManagedDeliveryTurnLifecycle(params: {
  deliveries: ReadonlyMap<string, PreparedManagedSystemEventDelivery>;
  original: TurnAdoptionLifecycle | undefined;
  getPersistedMessage: () => unknown;
  guarded: boolean;
}): ManagedDeliveryTurnLifecycle {
  const { deliveries, original } = params;
  if (deliveries.size === 0) {
    return { lifecycle: original, restoreIfNotHandedOff: () => {} };
  }
  // This turn now owns the deliveries' adoption claims for as long as it is in
  // flight (running, or handed to the followup queue): a replay can never take a
  // row from under it, however long it runs. Every end of the turn ends the hold.
  for (const delivery of deliveries.values()) {
    delivery.turnHold?.bind();
  }
  const endHolds = () => {
    for (const delivery of deliveries.values()) {
      delivery.turnHold?.end();
    }
  };
  let adopted = false;
  let handedOff = false;
  let restored = false;
  let awaitingPersistedInput = false;
  let receiptSettlement: Promise<void> | undefined;
  const settlePersistedInput = () => {
    if (awaitingPersistedInput && !receiptSettlement) {
      const persistedMessage = params.getPersistedMessage();
      if (persistedMessage) {
        receiptSettlement = settleManagedSystemEventsAfterTurnAdoption({
          deliveries: deliveries.values(),
          persistedMessage,
        });
      }
    }
    return receiptSettlement;
  };
  const restore = () => {
    if (adopted || restored) {
      endHolds();
      return;
    }
    restored = true;
    endHolds();
    // Each restore prepends its own events; restoring the last delivery first
    // leaves the queue in the original order.
    for (const delivery of [...deliveries.values()].toReversed()) {
      delivery.restore?.();
    }
  };
  const lifecycle: TurnAdoptionLifecycle = {
    ...original,
    onAdopted: async () => {
      adopted = true;
      try {
        const persistedMessage = params.getPersistedMessage();
        if (params.guarded && !persistedMessage) {
          await original?.onAdopted?.();
          awaitingPersistedInput = true;
          return;
        }
        await settleManagedSystemEventsAfterTurnAdoption({
          deliveries: deliveries.values(),
          persistedMessage,
          onTurnAdopted: original?.onAdopted,
        });
      } finally {
        if (!awaitingPersistedInput) {
          endHolds();
        }
      }
    },
    onDeferred: () => {
      const accepted = original?.onDeferred?.();
      if (accepted !== false) {
        handedOff = true;
      }
      return accepted;
    },
    onAbandoned: () => {
      restore();
      return original?.onAbandoned?.();
    },
    onSettled: () => {
      const finish = () => {
        restore();
        return original?.onSettled?.();
      };
      const settlement = settlePersistedInput();
      return settlement
        ? settlement.then(finish, async (error: unknown) => {
            await finish();
            throw error;
          })
        : finish();
    },
  };
  return {
    lifecycle,
    restoreIfNotHandedOff: () => {
      if (!handedOff) {
        const settlement = settlePersistedInput();
        if (settlement) {
          return settlement.finally(restore);
        }
        restore();
      }
      return undefined;
    },
  };
}

/**
 * Continuation's user-turn input: transcript ack ids for the managed deliveries the turn adopts,
 * and the returns a host-issued event turn consumes. Only the host names those; plugins cannot.
 */
function resolveContinuationTurnInput(
  deliveries: ReadonlyMap<string, PreparedManagedSystemEventDelivery>,
  opts: InternalGetReplyOptions | undefined,
): {
  sessionDeliveryAckIds?: readonly string[];
  inputDeliveries?: InternalGetReplyOptions["continuationInputDeliveries"];
} {
  const proposed = opts?.internalEventExecution ? opts.continuationInputDeliveries : undefined;
  const inputDeliveries = getReplySystemEventContext(opts)?.requireDelivery
    ? proposed?.filter(({ deliveryId }) => deliveries.has(deliveryId))
    : proposed;
  return {
    ...(deliveries.size > 0 ? { sessionDeliveryAckIds: [...deliveries.keys()] } : {}),
    ...(inputDeliveries?.length ? { inputDeliveries } : {}),
  };
}

/**
 * Binds an immediate reply turn to the managed deliveries its prompt carries. The
 * queued run and the runner opts carry one settle-on-adoption lifecycle, and the
 * immediate run restores the deliveries it neither adopted nor handed off.
 */
function bindManagedDeliveryReplyTurn(params: {
  deliveries: ReadonlyMap<string, PreparedManagedSystemEventDelivery>;
  opts: InternalGetReplyOptions | undefined;
  getPersistedMessage: () => unknown;
}): {
  lifecycle: TurnAdoptionLifecycle | undefined;
  opts: InternalGetReplyOptions | undefined;
  run: <T>(execute: () => Promise<T>) => Promise<T>;
} {
  const { opts } = params;
  const turn = composeManagedDeliveryTurnLifecycle({
    deliveries: params.deliveries,
    original: opts?.turnAdoptionLifecycle,
    getPersistedMessage: params.getPersistedMessage,
    guarded: getReplySystemEventContext(opts)?.requireDelivery === true,
  });
  return {
    lifecycle: turn.lifecycle,
    // The runner adopts an immediate turn through opts; it must carry the same
    // settle-on-adoption lifecycle the queued followupRun carries.
    opts:
      turn.lifecycle === opts?.turnAdoptionLifecycle
        ? opts
        : { ...opts, turnAdoptionLifecycle: turn.lifecycle },
    run: async <T>(execute: () => Promise<T>): Promise<T> => {
      try {
        return await execute();
      } finally {
        await turn.restoreIfNotHandedOff();
      }
    },
  };
}

/**
 * A turn's managed deliveries after admission: the transcript input it records, then the binding
 * of its queued run and runner opts once nothing but the run remains.
 */
export function prepareManagedDeliveryTurn(
  deliveries: ReadonlyMap<string, PreparedManagedSystemEventDelivery>,
) {
  return {
    turnInput: (opts: InternalGetReplyOptions | undefined) =>
      resolveContinuationTurnInput(deliveries, opts),
    bind: (
      followupRun: { turnAdoptionLifecycle?: TurnAdoptionLifecycle },
      opts: InternalGetReplyOptions | undefined,
      recorder: { getPersistedMessage?: () => unknown } | undefined,
    ) => {
      const turn = bindManagedDeliveryReplyTurn({
        deliveries,
        opts,
        getPersistedMessage: () => recorder?.getPersistedMessage?.(),
      });
      followupRun.turnAdoptionLifecycle = turn.lifecycle;
      return turn;
    },
  };
}
