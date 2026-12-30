import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { throwCollectedErrors } from "../../infra/error-graph-internal.js";
import type { GatewaySessionCreatorAccess } from "../session-access-authority.js";
import {
  guestTicketPageSize,
  type GuestTicketCommand,
  type GuestWorkerJob,
  type GuestWorkerLimits,
  type GuestWorkerReceipt,
  type GuestWorkerTicket,
} from "./guest-ticket.js";
import type { WorkerEnvironmentStore } from "./store.js";

class GuestWorkerAccessRevokedError extends Error {}

export type GuestWorkerRequest = Pick<GuestWorkerJob, "operationId" | "intentDigest"> & {
  authority: GatewaySessionCreatorAccess | undefined;
};

function bindJob({ operationId, intentDigest, authority }: GuestWorkerRequest) {
  if (!authority) {
    throw new Error("Guest worker requests require the authenticated session creator");
  }
  if (!/^[a-f0-9]{64}$/.test(intentDigest)) {
    throw new Error("Invalid guest worker intent");
  }
  const { profileId: principalId, storePath } = authority.creator;
  const { agentId, sessionKey, sessionId, lifecycleRevision } = authority.target;
  const chatDigest = sha256StableValue({
    agentId,
    storePath,
    sessionKey,
    sessionId,
    lifecycleRevision: lifecycleRevision ?? null,
  }).digest;
  return {
    job: { operationId, principalId, intentDigest, chatDigest },
    assertCurrent: authority.assertCurrent,
  };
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
  wake,
  scheduleLeaseWake,
  providerCallTimeoutMs,
}: {
  route: GuestWorkerRoute;
  store: WorkerEnvironmentStore;
  now: () => number;
  signal: AbortSignal;
  isPaused: () => boolean;
  wake: () => void;
  scheduleLeaseWake: (delayMs: number, run: () => void) => void;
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
  const admission = (job: GuestWorkerJob, assertCreatorCurrent?: () => void) => {
    let admitted = false;
    return () => {
      active();
      assertCreatorCurrent?.();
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
  type RequestChange = Extract<GuestTicketCommand, { kind: "submit" | "cancel" }>;
  async function changeRequest(command: RequestChange, admit: () => void, notify = false) {
    const [stored] = await store.guestTicket(command, admit);
    if (!stored) {
      return { ticket: undefined, changed: false };
    }
    const { changed = false, ...ticket } = stored;
    const inFlight =
      command.kind === "cancel" && ticket.stopRequested
        ? launching.get(ticket.operationId)
        : undefined;
    if (inFlight) {
      inFlight.abort();
    } else if (changed && notify) {
      requestWake();
    }
    return { ticket, changed };
  }
  const cancel = (job: GuestWorkerJob) => changeRequest({ kind: "cancel", job }, active);
  async function commitRequest(kind: RequestChange["kind"], request: GuestWorkerRequest) {
    const { job, assertCurrent } = bindJob(request);
    const command =
      kind === "submit" ? { kind, job, queueSeconds: limits.queueSeconds } : { kind, job };
    return (await changeRequest(command, admission(job, assertCurrent), true)).ticket;
  }
  let pass: Promise<void> | undefined;
  let wakeAfterSnapshot = false;
  function requestWake() {
    if (pass) {
      wakeAfterSnapshot = true;
    } else {
      wake();
    }
  }
  function observeLease(grantedAtMs: number, heldSeconds: number) {
    const remainingMs = grantedAtMs + heldSeconds * 1_000 - now();
    if (remainingMs > 0) {
      scheduleLeaseWake(remainingMs, requestWake);
    }
    return remainingMs;
  }
  async function launch(
    ticket: GuestWorkerTicket,
    grantedAtMs: number,
    controller: AbortController,
  ) {
    if (controller.signal.aborted) {
      return;
    }
    const remainingMs = observeLease(grantedAtMs, ticket.heldSeconds);
    if (remainingMs <= 0) {
      await cancel(ticket);
      return;
    }
    const deadline = AbortSignal.timeout(
      Math.min(
        providerCallTimeoutMs ?? resolveTimeoutMs("gateway.guest-queue.launch", 300_000),
        remainingMs,
      ),
    );
    const launchSignal = AbortSignal.any([signal, controller.signal, deadline]);
    try {
      await racePromiseWithAbortSignal(() => route.launch(ticket, launchSignal), launchSignal);
    } catch (error) {
      if (!controller.signal.aborted) {
        throw error;
      }
    }
  }
  async function inspect(ticket: GuestWorkerTicket, collect: (error: unknown) => void) {
    active();
    const { operationId, grantedAtMs, heldSeconds } = ticket;
    let observed = ticket;
    if (grantedAtMs === null) {
      return false;
    }
    let mustStop = !ticket.stopRequested && observeLease(grantedAtMs, heldSeconds) <= 0;
    if (!ticket.stopRequested && !mustStop) {
      try {
        mustStop = !route.isCurrent(ticket);
      } catch (error) {
        collect(error);
      }
    }
    if (!ticket.stopRequested && mustStop) {
      const { ticket: stopped } = await cancel(ticket);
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
      AbortSignal.timeout(
        Math.min(
          providerCallTimeoutMs ?? Infinity,
          resolveTimeoutMs("gateway.guest-queue.inspect", 10_000),
        ),
      ),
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
      const [settled] = await store.guestTicket({ kind: "settle", receipt }, active);
      return settled?.changed === true;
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
  let admitting: Promise<void> | undefined;
  let queuedAdmission: Promise<void> | undefined;
  function admitHead(snapshot?: GuestWorkerTicket[]): Promise<void> {
    if (admitting) {
      return (queuedAdmission ??= admitting.then(() => {
        queuedAdmission = undefined;
        return admitHead();
      }));
    }
    const errors: unknown[] = [];
    const launches: Promise<void>[] = [];
    const collect = (error: unknown) => {
      errors.push(error);
    };
    let more = false;
    const reserve = async (ticket: GuestWorkerTicket, admit: () => void) => {
      const { operationId } = ticket;
      if (launching.has(operationId)) {
        return "stale";
      }
      const controller = new AbortController();
      launching.set(operationId, controller);
      const finish = () => {
        launching.delete(operationId);
        if (controller.signal.aborted) {
          requestWake();
        }
      };
      let dispatch: Promise<void> | undefined;
      try {
        const [grant] = await store.guestTicket({ kind: "grant", operationId, limits }, admit);
        if (!grant) {
          return "stale";
        }
        if (!grant.outcome) {
          if (grant.grantedAtMs === null) {
            return "blocked";
          }
          dispatch = launch(grant, grant.grantedAtMs, controller);
        }
        return "advanced";
      } finally {
        if (dispatch) {
          launches.push(dispatch.catch(collect).finally(finish));
        } else {
          finish();
        }
      }
    };
    const fill = async () => {
      const waiting = snapshot ?? (await store.guestTicket({ kind: "head" }, active));
      let cleared = true;
      let canGrant = true;
      let advanced = false;
      for (const ticket of waiting) {
        const admit = admission(ticket);
        try {
          if (canGrant) {
            const result = await reserve(ticket, admit);
            if (result === "stale") {
              more = true;
              return;
            }
            if (result === "advanced") {
              advanced = true;
              continue;
            }
            canGrant = false;
          } else {
            admit();
          }
        } catch (error) {
          if (error instanceof GuestWorkerAccessRevokedError) {
            const result = await cancel(ticket).catch(collect);
            if (result?.ticket) {
              advanced ||= result.changed;
              continue;
            }
          } else {
            collect(error);
          }
          canGrant = false;
        }
        cleared = false;
      }
      more = waiting.length === guestTicketPageSize && advanced && cleared;
    };
    admitting = fill()
      .catch(collect)
      .finally(() => {
        admitting = undefined;
      });
    return admitting.then(async () => {
      if (more) {
        launches.push(admitHead().catch(collect));
      }
      await Promise.all(launches);
      throwCollectedErrors(errors, "Guest worker admission failed");
    });
  }

  let beforeSequence: number | undefined;
  async function drain() {
    const errors: unknown[] = [];
    const collect = (error: unknown) => {
      errors.push(error);
    };
    const sweep = await store
      .sweepGuestTickets(beforeSequence, active)
      .then((page) => {
        beforeSequence = page.nextBefore;
        return page;
      })
      .finally(() => {
        pass = undefined;
        if (wakeAfterSnapshot) {
          wakeAfterSnapshot = false;
          wake();
        }
      });
    const check = async (ticket: GuestWorkerTicket) => {
      if (await inspect(ticket, collect)) {
        await admitHead();
      }
    };
    const inspectWaiter = async (ticket: GuestWorkerTicket) => {
      active();
      if (!route.isCurrent(ticket)) {
        await cancel(ticket);
      }
    };
    await Promise.all([
      admitHead(sweep.head).catch(collect),
      ...sweep.active.map((ticket) => check(ticket).catch(collect)),
      ...sweep.backlog.map((ticket) => inspectWaiter(ticket).catch(collect)),
    ]);
    throwCollectedErrors(errors, "Guest worker reconciliation failed");
  }
  return {
    submit(request: GuestWorkerRequest) {
      return commitRequest("submit", request);
    },
    async status(request: GuestWorkerRequest) {
      const { job, assertCurrent } = bindJob(request);
      active();
      const ticket = await store.readGuestTicket(job);
      assertCurrent();
      active();
      if (ticket && !route.isCurrent(ticket)) {
        throw new GuestWorkerAccessRevokedError("Guest worker request is no longer authorized");
      }
      return ticket;
    },
    cancel(request: GuestWorkerRequest) {
      return commitRequest("cancel", request);
    },
    reconcile() {
      pass ??= Promise.resolve().then(drain);
      return pass;
    },
  };
}
