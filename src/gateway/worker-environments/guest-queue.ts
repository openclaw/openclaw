import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { throwCollectedErrors } from "../../infra/error-graph-internal.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import type { GatewaySessionAccessAuthority } from "../session-access-authority.js";
import type {
  GuestWorkerJob,
  GuestWorkerLimits,
  GuestWorkerReceipt,
  GuestWorkerTicket,
} from "./guest-ticket.js";
import type { WorkerEnvironmentStore } from "./store.js";

class GuestWorkerAccessRevokedError extends Error {}

export type GuestWorkerRequest = Omit<GuestWorkerJob, "chatDigest"> &
  Pick<GatewaySessionAccessAuthority["target"], "sessionId" | "lifecycleRevision"> & {
    chat: ChatRef;
  };

function bindJob({
  operationId,
  principalId,
  chat,
  sessionId,
  lifecycleRevision,
  intentDigest,
}: GuestWorkerRequest): GuestWorkerJob {
  if (
    !principalId.trim() ||
    principalId.length > 256 ||
    !chat.agentId.trim() ||
    !chat.storePath.trim() ||
    !chat.sessionKey.trim() ||
    !sessionId?.trim() ||
    !/^[a-f0-9]{64}$/.test(intentDigest)
  ) {
    throw new Error("Invalid guest worker identity or intent");
  }
  const { agentId, storePath, sessionKey } = chat;
  const chatDigest = sha256StableValue({
    agentId,
    storePath,
    sessionKey,
    sessionId,
    lifecycleRevision: lifecycleRevision ?? null,
  }).digest;
  return { operationId, principalId, intentDigest, chatDigest };
}

export type GuestWorkerRoute = {
  limits: GuestWorkerLimits;
  isCurrent: (job: GuestWorkerJob) => boolean;
  launch: (ticket: GuestWorkerTicket, signal: AbortSignal) => Promise<void>;
  reconcile: (
    ticket: GuestWorkerTicket,
    signal: AbortSignal,
  ) => Promise<GuestWorkerReceipt | undefined>;
};

export function createGuestWorkerQueue({
  route,
  store,
  signal,
  now,
  isPaused,
  providerCallTimeoutMs,
}: {
  route: GuestWorkerRoute;
  store: WorkerEnvironmentStore;
  now: () => number;
  signal: AbortSignal;
  isPaused: () => boolean;
  providerCallTimeoutMs?: number;
}) {
  const limits = { ...route.limits };
  if (
    ![limits.slots, limits.leaseSeconds, limits.queueSeconds, limits.dailySeconds].every(
      (value) => Number.isSafeInteger(value) && value > 0 && value <= 86_400,
    ) ||
    limits.leaseSeconds > limits.dailySeconds
  ) {
    throw new Error("Invalid guest worker limits");
  }
  const active = () => {
    signal.throwIfAborted();
    if (isPaused()) {
      throw new Error("Guest worker admission is paused");
    }
  };
  const admission = (job: GuestWorkerJob) => {
    let admitted = false;
    return () => {
      active();
      if (!admitted) {
        if (!route.isCurrent(job)) {
          throw new GuestWorkerAccessRevokedError("Guest worker request is no longer authorized");
        }
        admitted = true;
      }
    };
  };
  const launching = new Map<string, AbortController>();
  const lookups = new Map<string, { stopping: boolean; controller: AbortController }>();
  const cancel = async (job: GuestWorkerJob, admit = active) => {
    const [ticket] = await store.guestTicket({ kind: "cancel", job }, admit);
    if (ticket?.stopRequested) {
      launching.get(ticket.operationId)?.abort();
    }
    return ticket;
  };
  async function launch(ticket: GuestWorkerTicket) {
    const controller = new AbortController();
    launching.set(ticket.operationId, controller);
    try {
      const deadline = AbortSignal.timeout(
        Math.min(providerCallTimeoutMs ?? 300_000, ticket.heldSeconds * 1000),
      );
      const launchSignal = AbortSignal.any([signal, controller.signal, deadline]);
      await racePromiseWithAbortSignal(() => route.launch(ticket, launchSignal), launchSignal);
    } finally {
      launching.delete(ticket.operationId);
    }
  }
  async function inspect(ticket: GuestWorkerTicket, collect: (error: unknown) => void) {
    active();
    const { operationId, grantedAtMs, heldSeconds } = ticket;
    let observed = ticket;
    if (grantedAtMs === null) {
      return false;
    }
    let mustStop = now() >= grantedAtMs + heldSeconds * 1_000;
    if (!ticket.stopRequested && !mustStop) {
      try {
        mustStop = !route.isCurrent(ticket);
      } catch (error) {
        collect(error);
      }
    }
    if (!ticket.stopRequested && mustStop) {
      const stopped = await cancel(ticket);
      if (!stopped || stopped.outcome) {
        return false;
      }
      observed = stopped;
    }
    if (launching.has(operationId)) {
      return false;
    }
    const previous = lookups.get(operationId);
    if (previous && (previous.stopping || !observed.stopRequested)) {
      return false;
    }
    previous?.controller.abort();
    const controller = new AbortController();
    lookups.set(operationId, { stopping: observed.stopRequested, controller });
    const lookupSignal = AbortSignal.any([
      signal,
      controller.signal,
      AbortSignal.timeout(Math.min(providerCallTimeoutMs ?? 10_000, 10_000)),
    ]);
    try {
      const receipt = await racePromiseWithAbortSignal(
        () => route.reconcile(observed, lookupSignal),
        lookupSignal,
      );
      if (!receipt || controller.signal.aborted) {
        return false;
      }
      if (receipt.operationId !== operationId) {
        throw new Error("Guest worker receipt does not match the operation");
      }
      await store.guestTicket({ kind: "settle", receipt }, active);
      return true;
    } catch (error) {
      if (controller.signal.aborted) {
        return false;
      }
      throw error;
    } finally {
      if (lookups.get(operationId)?.controller === controller) {
        lookups.delete(operationId);
      }
    }
  }
  let beforeSequence: number | undefined;
  let pass: Promise<void> | undefined;
  async function drain() {
    const errors: unknown[] = [];
    const launches: Promise<void>[] = [];
    const collect = (error: unknown) => {
      errors.push(error);
    };
    try {
      const sweep = await store
        .sweepGuestTickets(beforeSequence, active)
        .then((page) => {
          beforeSequence = page.nextBefore;
          return page;
        })
        .finally(() => {
          pass = undefined;
        });
      let waiting = sweep.head;
      const fillSlots = async () => {
        const remaining: GuestWorkerTicket[] = [];
        let canGrant = true;
        for (const ticket of waiting) {
          const admit = admission(ticket);
          try {
            if (canGrant) {
              const [grant] = await store.guestTicket(
                { kind: "grant", operationId: ticket.operationId, limits },
                admit,
              );
              if (grant) {
                if (grant.grantedAtMs !== null && !grant.outcome) {
                  launches.push(launch(grant).catch(collect));
                }
                continue;
              }
              canGrant = false;
            } else {
              admit();
            }
          } catch (error) {
            if (error instanceof GuestWorkerAccessRevokedError) {
              await cancel(ticket).catch(collect);
              continue;
            }
            collect(error);
            canGrant = false;
          }
          remaining.push(ticket);
        }
        waiting = remaining;
      };
      let admissions = fillSlots().catch(collect);
      const check = async (ticket: GuestWorkerTicket) => {
        if (await inspect(ticket, collect)) {
          admissions = admissions.then(fillSlots).catch(collect);
        }
      };
      const inspectWaiter = async (ticket: GuestWorkerTicket) => {
        active();
        if (!route.isCurrent(ticket)) {
          await cancel(ticket);
        }
      };
      await Promise.all([
        ...sweep.active.map((ticket) => check(ticket).catch(collect)),
        ...sweep.backlog.map((ticket) => inspectWaiter(ticket).catch(collect)),
      ]);
      await admissions;
    } finally {
      await Promise.all(launches);
    }
    throwCollectedErrors(errors, "Guest worker reconciliation failed");
  }
  return {
    async submit(job: GuestWorkerRequest) {
      const request = bindJob(job);
      const [ticket] = await store.guestTicket(
        { kind: "submit", job: request, queueSeconds: limits.queueSeconds },
        admission(request),
      );
      return ticket;
    },
    async cancel(job: GuestWorkerRequest) {
      const request = bindJob(job);
      return cancel(request, admission(request));
    },
    reconcile() {
      pass ??= Promise.resolve().then(drain);
      return pass;
    },
  };
}
