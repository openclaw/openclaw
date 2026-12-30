import type { RegistrationLeaseRequest } from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { RecoveryAuthority } from "./client-recovery.js";
import type { ExclusiveRegistration } from "./exclusive-registration.js";

type Binding = RecoveryAuthority["binding"];
type LeasePin = { clawId: string; bindingDigest: string };
export type LeaseSigner = {
  /** The pinned binding this run may lease, or null until setup has settled. */
  pin(): LeasePin | null;
  /** Signs one lease request under the pinned Gateway key, or null when the pin changed. */
  sign(request: RegistrationLeaseRequest): Promise<string | null>;
  /** True only when Discovery's current published checkpoints are this run's accepted state. */
  matches(current: unknown): boolean;
};
type LeaseAnswer =
  | { status: "granted"; holder: string; validForMs: number; current?: unknown }
  | { status: "unlinked" }
  | { status: "refused" }
  | { status: "released" };
type LeaseTransport = {
  challenge(clawId: string, signal: AbortSignal): Promise<string>;
  lease(clawId: string, statement: string, signal: AbortSignal): Promise<LeaseAnswer>;
};
export type RegistrationLeaseState =
  /**
   * `checking` until Discovery first answers; `held_elsewhere` once it refuses because another run
   * holds the registration; `unreachable` after a request fails or a held lease lapses without an answer.
   */
  | { state: "stopped" | "checking" | "held_elsewhere" | "unreachable" | "stale" }
  | { state: "unlinked"; clawId: string }
  | { state: "held"; holder: string; remainingMs: number };

/** The run's registration plus change notification and release on shutdown. */
export type RegistrationOwner = ExclusiveRegistration & {
  subscribe(listener: () => void): () => void;
  stop(): Promise<void>;
  status(): RegistrationLeaseState;
};

type Held = LeasePin & { holder: string; instance: symbol; deadline: number };

const MIN_RENEW_MS = 250;
const STALE_RETRY_FACTOR = 10;

/**
 * Holds this run's exclusive Discovery registration. Deadlines start when a request is sent and use
 * a monotonic clock, so this run stops treating the registration as held no later than Discovery
 * expires it. Loss, expiry and release are reported to subscribers immediately.
 */
export function createRegistrationLease(params: {
  transport: LeaseTransport;
  signer: LeaseSigner;
  audience: string;
  retryMs: number;
  /** Upper bound for one challenge and lease round trip. */
  requestTimeoutMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}) {
  const requestTimeoutMs =
    params.requestTimeoutMs ?? resolveTimeoutMs("gateway.registration-lease.request", 10_000);
  const now = params.now ?? (() => performance.now());
  const run = Symbol("registration-lease-run");
  const listeners = new Set<() => void>();
  let held: Held | null = null;
  let stale = false;
  let retired: string | undefined;
  let waiting: "checking" | "held_elsewhere" | "unreachable" = "checking";
  let started = false;
  let lifecycle = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> = Promise.resolve();
  let inflight: AbortController | undefined;

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        params.onError?.(error);
      }
    }
  };
  const schedule = (delayMs: number, step: () => Promise<void>) => {
    clearTimeout(timer);
    if (!started) {
      return;
    }
    timer = setTimeout(
      () => {
        pending = pending.then(step, step);
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
  };
  const live = () => (held && now() < held.deadline ? held : null);
  /** Staleness compares this run's state with Discovery's, so a refusal or lost answer keeps it. */
  const wait = (next: typeof waiting) => {
    const changed = !stale && waiting !== next;
    waiting = next;
    if (changed && !held) {
      notify();
    }
  };

  function lose(reason: typeof waiting = "unreachable") {
    clearTimeout(expiry);
    if (!held) {
      return;
    }
    held = null;
    stale = false;
    waiting = reason;
    inflight?.abort();
    notify();
    schedule(params.retryMs, acquire);
  }
  function hold(next: Held, sentAt: number, validForMs: number) {
    const changed = held?.instance !== next.instance;
    held = next;
    armExpiry(next);
    schedule(Math.max(MIN_RENEW_MS, sentAt + validForMs / 3 - now()), renew);
    if (changed) {
      notify();
    }
  }

  function armExpiry(next: Held) {
    clearTimeout(expiry);
    expiry = setTimeout(
      () => {
        if (held !== next) {
          return;
        }
        if (now() >= next.deadline) {
          lose();
        } else {
          armExpiry(next);
        }
      },
      Math.max(1, Math.ceil(next.deadline - now())),
    );
    expiry.unref?.();
  }

  async function request(
    pin: LeasePin,
    op: RegistrationLeaseRequest["op"],
    holder: string | null,
    deadline = Number.POSITIVE_INFINITY,
  ) {
    inflight = new AbortController();
    const signal = AbortSignal.any([
      lifecycle.signal,
      inflight.signal,
      AbortSignal.timeout(Math.max(1, Math.floor(Math.min(requestTimeoutMs, deadline - now())))),
    ]);
    const sentAt = now();
    const challenge = await params.transport.challenge(pin.clawId, signal);
    const statement = await params.signer.sign({
      op,
      audience: params.audience,
      challenge,
      holder,
    });
    if (statement === null || signal.aborted) {
      return null;
    }
    return { sentAt, answer: await params.transport.lease(pin.clawId, statement, signal) };
  }

  function retire(clawId: string) {
    clearTimeout(expiry);
    held = null;
    stale = false;
    waiting = "checking";
    retired = clawId;
    notify();
    schedule(params.retryMs, acquire);
  }

  async function acquire() {
    if (!started || held) {
      return;
    }
    const pin = params.signer.pin();
    if (retired) {
      if (retired !== pin?.clawId) {
        retired = undefined;
      }
      notify();
    }
    if (!pin || retired) {
      schedule(params.retryMs, acquire);
      return;
    }
    try {
      const result = await request(pin, "acquire", null);
      if (!started) {
        return;
      }
      if (result?.answer.status === "unlinked") {
        retire(pin.clawId);
        return;
      }
      if (result?.answer.status === "refused") {
        wait("held_elsewhere");
      } else if (result?.answer.status === "granted" && validWindow(result.answer.validForMs)) {
        const { holder, validForMs, current } = result.answer;
        const deadline = result.sentAt + validForMs;
        const wasStale = stale;
        stale = !params.signer.matches(current);
        if (stale) {
          await release(pin, holder, deadline);
          if (!wasStale) {
            notify();
          }
          schedule(params.retryMs * STALE_RETRY_FACTOR, acquire);
          return;
        }
        if (now() < deadline) {
          hold(
            { ...pin, holder, instance: Symbol("registration"), deadline },
            result.sentAt,
            validForMs,
          );
          return;
        }
      }
    } catch (error) {
      if (!lifecycle.signal.aborted) {
        params.onError?.(error);
        wait("unreachable");
      }
    }
    schedule(params.retryMs, acquire);
  }

  async function renew() {
    const current = live();
    if (!started) {
      return;
    }
    if (!current) {
      lose();
      return;
    }
    const pin = params.signer.pin();
    if (!pin || pin.clawId !== current.clawId || pin.bindingDigest !== current.bindingDigest) {
      lose("checking");
      return;
    }
    try {
      const result = await request(pin, "renew", current.holder, current.deadline);
      if (!started || held !== current) {
        return;
      }
      if (result?.answer.status === "unlinked") {
        retire(pin.clawId);
        return;
      }
      if (result?.answer.status === "refused") {
        lose("held_elsewhere");
        return;
      }
      if (result?.answer.status === "granted" && validWindow(result.answer.validForMs)) {
        const { validForMs } = result.answer;
        const deadline = Math.max(current.deadline, result.sentAt + validForMs);
        hold({ ...current, deadline }, result.sentAt, validForMs);
        return;
      }
    } catch (error) {
      if (!lifecycle.signal.aborted) {
        params.onError?.(error);
      }
    }
    if (held === current) {
      schedule(Math.min(params.retryMs, Math.max(0, current.deadline - now())), renew);
    }
  }

  async function release(pin: LeasePin, holder: string, deadline: number) {
    const abort = new AbortController();
    const guard = setTimeout(() => abort.abort(), Math.max(0, deadline - now()));
    try {
      const challenge = await params.transport.challenge(pin.clawId, abort.signal);
      const statement = await params.signer.sign({
        op: "release",
        audience: params.audience,
        challenge,
        holder,
      });
      if (statement !== null) {
        await params.transport.lease(pin.clawId, statement, abort.signal);
      }
    } catch (error) {
      params.onError?.(error);
    } finally {
      clearTimeout(guard);
    }
  }

  const registration: ExclusiveRegistration & {
    start(): void;
    stop(): Promise<void>;
    subscribe(listener: () => void): () => void;
    status(): RegistrationLeaseState;
  } = {
    run,
    current(binding: Readonly<Binding>) {
      const current = live();
      if (
        !current ||
        current.clawId !== binding.clawId ||
        current.bindingDigest !== binding.bindingDigest
      ) {
        return null;
      }
      return {
        run,
        instance: current.instance,
        clawId: current.clawId,
        bindingDigest: current.bindingDigest,
      };
    },
    start() {
      if (started) {
        return;
      }
      started = true;
      retired = undefined;
      stale = false;
      waiting = "checking";
      lifecycle = new AbortController();
      schedule(0, acquire);
    },
    async stop() {
      if (!started) {
        return;
      }
      started = false;
      clearTimeout(timer);
      clearTimeout(expiry);
      lifecycle.abort();
      await pending;
      const current = live();
      held = null;
      if (current) {
        notify();
        await release(current, current.holder, current.deadline);
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    status() {
      if (started && retired) {
        return { state: "unlinked", clawId: retired };
      }
      const current = live();
      if (current) {
        return { state: "held", holder: current.holder, remainingMs: current.deadline - now() };
      }
      return { state: !started ? "stopped" : stale ? "stale" : waiting };
    },
  };
  return registration;
}

function validWindow(validForMs: number) {
  return Number.isSafeInteger(validForMs) && validForMs > 0;
}

/** Discovery's lease routes over fetch. */
export function createLeaseTransport(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): LeaseTransport {
  const url = (clawId: string, path: string) =>
    new URL(`/v2/claws/${encodeURIComponent(clawId)}/${path}`, baseUrl).href;
  return {
    async challenge(clawId, signal) {
      const response = await fetchImpl(url(clawId, "lease-challenge"), { method: "POST", signal });
      if (response.status !== 201) {
        throw new Error(`Discovery lease challenge failed: ${response.status}`);
      }
      const body: unknown = await response.json();
      if (
        !body ||
        typeof body !== "object" ||
        !("challenge" in body) ||
        typeof body.challenge !== "string"
      ) {
        throw new Error("Discovery returned an invalid lease challenge");
      }
      return body.challenge;
    },
    async lease(clawId, statement, signal) {
      const response = await fetchImpl(url(clawId, "lease"), {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ statement }),
        signal,
      });
      if (response.status === 410) {
        const result: unknown = await response.json();
        if (
          result &&
          typeof result === "object" &&
          "status" in result &&
          result.status === "unlinked" &&
          "clawId" in result &&
          result.clawId === clawId
        ) {
          return { status: "unlinked" };
        }
        throw new Error("Discovery returned an invalid retirement");
      }
      if (response.status === 409) {
        return { status: "refused" };
      }
      if (response.status === 204) {
        return { status: "released" };
      }
      if (response.status !== 200 && response.status !== 201) {
        throw new Error(`Discovery lease request failed: ${response.status}`);
      }
      const body: unknown = await response.json();
      if (
        !body ||
        typeof body !== "object" ||
        !("holder" in body) ||
        typeof body.holder !== "string" ||
        !("validForMs" in body) ||
        typeof body.validForMs !== "number"
      ) {
        throw new Error("Discovery returned an invalid lease grant");
      }
      return {
        status: "granted",
        holder: body.holder,
        validForMs: body.validForMs,
        current: "current" in body ? body.current : undefined,
      };
    },
  };
}
