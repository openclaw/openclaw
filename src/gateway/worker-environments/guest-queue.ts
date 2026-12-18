import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { throwCollectedErrors } from "../../infra/error-graph-internal.js";
import type { GatewaySessionCreatorAccess } from "../session-access-authority.js";
import type {
  GuestWorkerJob,
  GuestWorkerLimits,
  GuestWorkerReceipt,
  GuestWorkerTicket,
} from "./guest-ticket.js";
import type { WorkerEnvironmentStore } from "./store.js";

export type GuestWorkerRequest = Pick<GuestWorkerJob, "operationId" | "intentDigest"> & {
  authority: GatewaySessionCreatorAccess | undefined;
};

function bindJob({ operationId, intentDigest, authority }: GuestWorkerRequest) {
  if (!authority) {
    throw new Error("Guest worker requests require the authenticated session creator");
  }
  authority.assertCurrent();
  if (!/^[a-f0-9]{64}$/.test(intentDigest)) {
    throw new Error("Invalid guest worker intent");
  }
  const { profileId, storePath } = authority.creator;
  const { agentId, sessionKey, sessionId, lifecycleRevision } = authority.target;
  const request: GuestWorkerJob = {
    operationId,
    principalId: profileId,
    intentDigest,
    chatDigest: sha256StableValue({
      agentId,
      storePath,
      sessionKey,
      sessionId,
      lifecycleRevision: lifecycleRevision ?? null,
    }).digest,
  };
  return { request, assertCurrent: authority.assertCurrent };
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
  const authorize = (job: GuestWorkerJob) => {
    active();
    if (!route.isCurrent(job)) {
      throw new Error("Guest worker request is no longer authorized");
    }
  };
  const bindRequest = (job: GuestWorkerRequest) => {
    const { request, assertCurrent } = bindJob(job);
    const check = () => {
      assertCurrent();
      authorize(request);
    };
    return { request, check };
  };
  const launching = new Map<string, AbortController>();
  const lookups = new Map<string, { stopping: boolean; controller: AbortController }>();
  const cancel = async (job: GuestWorkerJob, assertCurrent = active) => {
    const [ticket] = await store.guestTicket({ kind: "cancel", job }, assertCurrent);
    if (ticket?.stopRequested) {
      launching.get(ticket.operationId)?.abort();
    }
    return ticket;
  };
  async function launch(ticket: GuestWorkerTicket) {
    authorize(ticket);
    const controller = new AbortController();
    launching.set(ticket.operationId, controller);
    try {
      const deadline = AbortSignal.timeout(
        Math.min(providerCallTimeoutMs ?? 300_000, ticket.heldSeconds * 1000),
      );
      const launchSignal = AbortSignal.any([signal, controller.signal, deadline]);
      await racePromiseWithAbortSignal(route.launch(ticket, launchSignal), launchSignal);
    } finally {
      launching.delete(ticket.operationId);
    }
  }
  async function inspect(ticket: GuestWorkerTicket) {
    active();
    const { operationId, grantedAtMs, heldSeconds } = ticket;
    let observed = ticket;
    if (grantedAtMs === null) {
      return false;
    }
    if (
      !ticket.stopRequested &&
      (now() >= grantedAtMs + heldSeconds * 1_000 || !route.isCurrent(ticket))
    ) {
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
  let pass: Promise<void> | undefined;
  async function drain() {
    const errors: unknown[] = [];
    const launches: Promise<void>[] = [];
    const collect = (error: unknown) => {
      errors.push(error);
    };
    try {
      const tickets = await store.guestTicket({ kind: "sweep" }, active).finally(() => {
        pass = undefined;
      });
      const waiting = tickets.filter((ticket) => ticket.grantedAtMs === null);
      const fillSlots = async () => {
        while (waiting.length > 0) {
          const ticket = waiting[0]!;
          if (!route.isCurrent(ticket)) {
            await cancel(ticket);
          } else {
            const [grant] = await store.guestTicket(
              { kind: "grant", operationId: ticket.operationId, limits },
              () => authorize(ticket),
            );
            if (!grant) {
              return;
            }
            if (grant.grantedAtMs !== null && !grant.outcome) {
              launches.push(launch(grant).catch(collect));
            }
          }
          waiting.shift();
        }
      };
      let admissions = fillSlots().catch(collect);
      const check = async (ticket: GuestWorkerTicket) => {
        if (ticket.grantedAtMs !== null && (await inspect(ticket))) {
          admissions = admissions.then(fillSlots).catch(collect);
        }
      };
      await Promise.all(tickets.map((ticket) => check(ticket).catch(collect)));
      await admissions;
    } finally {
      await Promise.all(launches);
    }
    throwCollectedErrors(errors, "Guest worker reconciliation failed");
  }
  return {
    async submit(job: GuestWorkerRequest) {
      const { request, check } = bindRequest(job);
      const [ticket] = await store.guestTicket(
        { kind: "submit", job: request, queueSeconds: limits.queueSeconds },
        check,
      );
      check();
      return ticket;
    },
    async status(job: GuestWorkerRequest) {
      active();
      const { request, assertCurrent } = bindJob(job);
      const ticket = await store.readGuestTicket(request);
      assertCurrent();
      active();
      if (ticket) {
        authorize(ticket);
      }
      return ticket;
    },
    async cancel(job: GuestWorkerRequest) {
      const { request, check } = bindRequest(job);
      check();
      const ticket = await cancel(request, check);
      check();
      return ticket;
    },
    reconcile() {
      pass ??= Promise.resolve().then(drain);
      return pass;
    },
  };
}
