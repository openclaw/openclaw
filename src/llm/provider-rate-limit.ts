import { randomInt } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { FailoverError } from "../agents/failover/error.js";
import { isRateLimitErrorMessage } from "../agents/failover/message-patterns.js";
import {
  hasOrganizationTpmRateLimitEvidence,
  hasSharedRateLimitEvidence,
  resolveRetryAfterMs,
} from "../agents/failover/retry-evidence.js";
import { resolveSecretSentinel } from "../secrets/sentinel.js";
import { AsyncContext } from "../shared/async-context.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import { getModelTransportContext } from "./model-transport-context.js";
import type { AssistantMessage, Model, SimpleStreamOptions } from "./types.js";

const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

type WaitOptions = {
  priority: "interactive" | "background";
  maxRetryDelayMs: number;
  provider: string;
  model: string;
  retryDeadline?: number;
  signal?: AbortSignal;
  onWait?: (retryAt: number) => () => void;
  physicalSend?: boolean;
};

type Waiter = WaitOptions & {
  order: number;
  gate: Gate;
  abort: () => void;
  resolve: () => void;
  reject: (error: unknown) => void;
  stopWaiting?: () => void;
  done: boolean;
};

type Gate = {
  // Gate deadlines stay monotonic; status boundaries project them to epoch timestamps.
  keys: Set<string>;
  // Names the providers whose env/config keys could own this gate.
  providers: Set<string>;
  retryAt: number;
  nextAt: number;
  expiresAt: number;
  queue: Waiter[];
  timer?: ReturnType<typeof setTimeout>;
  // Unknown scope permits one check in flight; known shared scope never does.
  probe?: "checking" | "superseded" | "shared";
};

type TargetedProbe = {
  matchesBearer: (sent: string) => boolean;
  // One reservation per check, including nested transports and redirects.
  admission?: "waiting" | { scope: string } | "sent" | "closed";
  observed?: { key: string; gate: Gate };
};

// Source and built SDK consumers can coexist in one process.
const state = resolveGlobalSingleton(Symbol.for("openclaw.providerRateLimit"), () => ({
  gates: new Map<string, Gate>(),
  waiterOrder: 0,
}));
const { gates } = state;
const admittedAccount = Symbol.for("openclaw.providerRateLimit.admittedAccount");
const admissionContext = new AsyncContext<{ pendingUntil?: number; probe?: TargetedProbe }>(
  Symbol.for("openclaw.providerRateLimit.retryDeadline"),
);

// Direct provider calls do not necessarily have an embedded diagnostic context.
// Retain just their numeric ceiling, never the stream options (key, signal, callbacks).
const admittedSendLimit = new AsyncContext<number>(
  Symbol.for("openclaw.providerRateLimit.sendLimit"),
);

function sendWaitLimit(
  callCap: number | undefined,
  timeoutMs: number | undefined,
  context: ReturnType<typeof getModelTransportContext>,
) {
  const enclosingCap = context?.maxRetryDelayMs;
  const cap = callCap ?? enclosingCap ?? DEFAULT_MAX_RETRY_DELAY_MS;
  return Math.min(
    cap > 0 ? cap : Infinity,
    enclosingCap !== undefined && enclosingCap > 0 ? enclosingCap : Infinity,
    timeoutMs ?? Infinity,
    context?.timeoutMs ?? Infinity,
  );
}

function hasActiveQueue(gate: Gate): boolean {
  return gate.queue.length > 0 || gate.nextAt > monotonicNow();
}

/** Run one pinned completion. The caller resolves only after verifying its target and visible text. */
export async function withTargetedRateLimitProbe<T>(
  target: Pick<TargetedProbe, "matchesBearer"> & { settle?: () => Promise<void> },
  run: () => Promise<T>,
): Promise<T> {
  const probe: TargetedProbe = { matchesBearer: target.matchesBearer };
  try {
    const result = await admissionContext.run({ ...admissionContext.getStore(), probe }, run);
    const held = probe.observed;
    if (held && held.gate.probe !== "checking") {
      throw new Error("The provider reported a new limit during the account check.");
    }
    if (probe.admission !== "sent") {
      throw new Error("The account check did not reach the provider.");
    }
    await target.settle?.();
    if (
      held &&
      held.gate.probe === "checking" &&
      gates.get(held.key) === held.gate &&
      !hasActiveQueue(held.gate)
    ) {
      clearTimeout(held.gate.timer);
      gates.delete(held.key);
    }
    return result;
  } finally {
    probe.admission = "closed";
    const held = probe.observed?.gate;
    if (held && held.probe !== "shared") {
      held.probe = undefined;
    }
  }
}

/** Bound only the next admission with a monotonic deadline, not useful responses or later tools. */
export function withProviderRateLimitRetryDeadline<T>(
  deadline: number | undefined,
  run: () => T,
): T {
  return admissionContext.run(
    { probe: admissionContext.getStore()?.probe, pendingUntil: deadline },
    run,
  );
}

function retryDeadlineError(waiter: Waiter) {
  return new FailoverError(
    "429 Shared organization token rate limit exceeded the same-model retry wait budget.",
    {
      reason: "rate_limit",
      status: 429,
      code: "rate_limit_exceeded",
      provider: waiter.provider,
      model: waiter.model,
      rateLimitResetAt: Date.now() + waiter.gate.retryAt - monotonicNow(),
    },
  );
}

function stopWaiting(waiter: Waiter) {
  try {
    waiter.stopWaiting?.();
  } catch {
    // Status reporting must not hold provider admission open.
  }
  waiter.stopWaiting = undefined;
}

function notify(waiter: Waiter) {
  stopWaiting(waiter);
  const now = monotonicNow();
  if (
    waiter.retryDeadline !== undefined &&
    Math.max(now, waiter.gate.retryAt, waiter.gate.nextAt) >= waiter.retryDeadline
  ) {
    waiter.gate.queue.splice(waiter.gate.queue.indexOf(waiter), 1);
    finish(waiter, retryDeadlineError(waiter));
    return;
  }
  const floorMs = waiter.gate.retryAt - now;
  if (waiter.maxRetryDelayMs > 0 && floorMs > waiter.maxRetryDelayMs) {
    waiter.gate.queue.splice(waiter.gate.queue.indexOf(waiter), 1);
    // An excessive resend wait must yield the provider response, not an SDK connection error.
    if (waiter.physicalSend) {
      finish(waiter);
      return;
    }
    finish(
      waiter,
      new FailoverError(
        `429 Shared model rate limit. Retry-After: ${floorMs / 1000} seconds exceeds maxRetryDelayMs=${waiter.maxRetryDelayMs}.`,
        {
          reason: "rate_limit",
          status: 429,
          code: "rate_limit_exceeded",
          provider: waiter.provider,
          model: waiter.model,
          rateLimitResetAt: Date.now() + floorMs,
        },
      ),
    );
    return;
  }
  try {
    waiter.stopWaiting = waiter.onWait?.(
      Date.now() + Math.max(waiter.gate.retryAt, waiter.gate.nextAt) - now,
    );
  } catch {
    // Status reporting is best effort; the queue still owns admission.
  }
  if (waiter.done) {
    stopWaiting(waiter);
  }
}

function finish(waiter: Waiter, error?: unknown) {
  waiter.done = true;
  waiter.signal?.removeEventListener("abort", waiter.abort);
  stopWaiting(waiter);
  if (error !== undefined) {
    waiter.reject(error);
  } else {
    waiter.resolve();
  }
}

function schedule(gate: Gate) {
  clearTimeout(gate.timer);
  const admissionAt = Math.max(gate.retryAt, gate.nextAt);
  const deadline = Math.min(...gate.queue.map((waiter) => waiter.retryDeadline ?? Infinity));
  const wakeAt = gate.queue.length
    ? Math.min(admissionAt, gate.expiresAt, deadline)
    : gate.expiresAt;
  // Shared recovery outlives the request that last adjusted its floor.
  gate.timer = runInDetachedAsyncContext(() =>
    setTimeout(
      () => {
        for (const waiter of gate.queue.slice()) {
          if (waiter.retryDeadline !== undefined && monotonicNow() >= waiter.retryDeadline) {
            gate.queue.splice(gate.queue.indexOf(waiter), 1);
            finish(waiter, retryDeadlineError(waiter));
          }
        }
        if (monotonicNow() >= gate.expiresAt) {
          for (const key of gate.keys) {
            gates.delete(key);
          }
          gate.queue.splice(0).forEach((waiter) => finish(waiter));
          return;
        }
        if (monotonicNow() < admissionAt || !gate.queue.length) {
          schedule(gate);
          return;
        }
        const interactive = gate.queue.findIndex((waiter) => waiter.priority === "interactive");
        const released = gate.queue.splice(Math.max(0, interactive), 1);
        gate.nextAt = monotonicNow() + randomInt(100, 251);
        schedule(gate);
        released.forEach((waiter) => finish(waiter));
      },
      Math.min(2_147_483_647, Math.max(0, wakeAt - monotonicNow())),
    ),
  );
  if (!gate.queue.length) {
    gate.timer.unref();
  }
}

function merge(gate: Gate, other: Gate) {
  clearTimeout(other.timer);
  gate.retryAt = Math.max(gate.retryAt, other.retryAt);
  gate.nextAt = Math.max(gate.nextAt, other.nextAt);
  gate.expiresAt = Math.max(gate.expiresAt, other.expiresAt);
  for (const provider of other.providers) {
    gate.providers.add(provider);
  }
  for (const key of other.keys) {
    gate.keys.add(key);
    gates.set(key, gate);
  }
  for (const waiter of other.queue) {
    waiter.gate = gate;
    gate.queue.push(waiter);
  }
  gate.queue.sort((a, b) => a.order - b.order);
}

function requestScope(model: Pick<Model, "id" | "provider" | "baseUrl">): string {
  return sha256Hex(JSON.stringify([model.provider, model.baseUrl, model.id]));
}

/** A provider-internal replay or redirect cannot spend the pinned admission twice. */
export function claimTargetedProbeFetch(
  model: Pick<Model, "id" | "provider" | "baseUrl">,
  headers: HeadersInit | undefined,
): void {
  const probe = admissionContext.getStore()?.probe;
  if (probe) {
    if (typeof probe.admission !== "object" || probe.admission.scope !== requestScope(model)) {
      throw new Error("A targeted account check cannot send an unadmitted provider request.");
    }
    const physical = new Headers(headers);
    const bearer = physical.get("authorization")?.match(/^Bearer (\S+)$/iu)?.[1];
    if (
      !bearer ||
      !probe.matchesBearer(bearer) ||
      physical.has("x-api-key") ||
      physical.has("api-key")
    ) {
      throw new Error("The account check did not select the saved bearer credential.");
    }
    probe.admission = "sent";
  }
}

function rateLimitKey(
  scope: string,
  organization: string | null | undefined,
  credential: string | null | undefined,
) {
  // Explicit organization selection can put the same credential in different buckets.
  return organization
    ? `${scope}:org:${sha256Hex(organization)}`
    : credential
      ? `${scope}:credential:${sha256Hex(plainCredential(credential))}`
      : undefined;
}

/** Secret refs are admitted as process-local sentinels and sent as the stored value. */
function plainCredential(credential: string) {
  const value = credential.replace(/^Bearer\s+/i, "");
  return resolveSecretSentinel(value) ?? value;
}

function requestIdentity(
  model: Pick<Model, "id" | "provider" | "baseUrl" | "headers">,
  options?: Pick<SimpleStreamOptions, "apiKey" | "headers">,
) {
  const headers = new Map(
    [...Object.entries(model.headers ?? {}), ...Object.entries(options?.headers ?? {})].map(
      ([name, value]) => [name.toLowerCase(), value] as const,
    ),
  );
  const scope = requestScope(model);
  const organization = headers.get("openai-organization");
  const credential = headers.get("authorization") ?? options?.apiKey;
  const key = rateLimitKey(scope, organization, credential);
  return { scope, key, organization };
}

/** Known rate limits remain saturated through the gate's recovery window. */
export function getProviderRateLimitState(
  model: Pick<Model, "id" | "provider" | "baseUrl" | "headers">,
  options?: Pick<SimpleStreamOptions, "apiKey" | "headers">,
): { retryAt: number; expiresAt: number } | undefined {
  const { key } = requestIdentity(model, options);
  const gate = key ? gates.get(key) : undefined;
  if (!gate) {
    return undefined;
  }
  const now = monotonicNow();
  if (gate.expiresAt <= now) {
    return undefined;
  }
  const epochOffset = Date.now() - now;
  return {
    retryAt: epochOffset + Math.max(gate.retryAt, gate.nextAt),
    expiresAt: epochOffset + gate.expiresAt,
  };
}

function waitAtGate(gate: Gate, options: WaitOptions): Promise<void> {
  const { signal } = options;
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const waiter: Waiter = {
      ...options,
      gate,
      order: state.waiterOrder++,
      resolve,
      reject,
      done: false,
      abort() {
        const queue = waiter.gate.queue;
        queue.splice(queue.indexOf(waiter), 1);
        finish(waiter, signal?.reason);
        schedule(waiter.gate);
      },
    };
    gate.queue.push(waiter);
    signal?.addEventListener("abort", waiter.abort, { once: true });
    notify(waiter);
    if (!waiter.done) {
      schedule(gate);
    }
  });
}

export function listProviderRateLimitGateProviders(): string[] {
  return [...new Set(Array.from(gates.values(), (gate) => [...gate.providers]).flat())];
}

/**
 * Operator recovery for the given credentials only: end their learned floors and let the limiter
 * pace any queued sends. Shared limits, and gates another credential also holds, keep their deadline.
 */
export function clearProviderRateLimitGates(credentials: Iterable<string>): void {
  const owned = new Set(Array.from(credentials, (value) => rateLimitKey("", undefined, value)));
  for (const gate of new Set(gates.values())) {
    const held = [...gate.keys].flatMap((key) => {
      const at = key.indexOf(":credential:");
      return at < 0 ? [] : [key.slice(at)];
    });
    if (gate.probe === "shared" || !held.length || !held.every((key) => owned.has(key))) {
      continue;
    }
    if (!gate.queue.length) {
      clearTimeout(gate.timer);
      for (const key of gate.keys) {
        gates.delete(key);
      }
      continue;
    }
    gate.retryAt = monotonicNow();
    gate.expiresAt = gate.retryAt + 60_000;
    for (const waiter of gate.queue.slice()) {
      notify(waiter);
    }
    schedule(gate);
  }
}

/** An internal HTTP replay can outlive admission and a peer can learn a new floor. */
export function waitForOrdinaryProviderSend(
  model: Pick<Model, "id" | "provider" | "baseUrl">,
  headers: HeadersInit | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): Promise<void> | undefined {
  // Targeted checks have their own one-shot physical claim, including redirects.
  if (!gates.size || !headers || admissionContext.getStore()?.probe) {
    return undefined;
  }
  const physical = headers instanceof Headers ? headers : new Headers(headers);
  const key = rateLimitKey(
    requestScope(model),
    physical.get("openai-organization"),
    physical.get("authorization"),
  );
  const gate = key ? gates.get(key) : undefined;
  // Do not enter pacing a second time after stream admission already released us.
  if (!gate || gate.retryAt <= monotonicNow()) {
    return undefined;
  }
  const context = getModelTransportContext();
  return waitAtGate(gate, {
    physicalSend: true,
    provider: model.provider,
    model: model.id,
    signal,
    priority: context?.priority ?? "background",
    onWait: context?.onRateLimitWait,
    maxRetryDelayMs: sendWaitLimit(admittedSendLimit.getStore(), timeoutMs, context),
  });
}

/** Coordinates known shared rate limits; the caller remains the sole retry owner. */
export function createProviderRateLimitRequest<T extends SimpleStreamOptions>(
  model: Pick<Model, "id" | "provider" | "baseUrl" | "headers">,
  options: T & { [admittedAccount]?: string },
) {
  const { scope, key, organization } = requestIdentity(model, options);
  const signal = options?.signal;
  const inherited = key !== undefined && options?.[admittedAccount] === key;
  const retryDeadline = admissionContext.getStore();
  const admittedOptions = key && !inherited ? { ...options, [admittedAccount]: key } : options;

  return {
    // Delegating transports carry one admission to the physical request. A different
    // account or model must enter its own gate; unrelated calls do not inherit admission.
    runWithSendLimit<R>(run: (options: T) => R): R {
      const inheritedLimit = inherited ? admittedSendLimit.getStore() : undefined;
      const limit = sendWaitLimit(
        options.maxRetryDelayMs ?? inheritedLimit,
        clampPositiveTimerTimeoutMs(options.timeoutMs),
        getModelTransportContext(),
      );
      return admittedSendLimit.run(Math.min(limit, inheritedLimit ?? Infinity), () =>
        run(admittedOptions),
      );
    },
    async wait(
      onWait?: (retryAt: number) => () => void,
      priority: "interactive" | "background" = "background",
    ): Promise<void> {
      signal?.throwIfAborted();
      const gate = key && !inherited ? gates.get(key) : undefined;
      const probe = !inherited ? retryDeadline?.probe : undefined;
      if (probe) {
        if (probe.admission !== undefined) {
          throw new Error("A targeted account check cannot send a second provider request.");
        }
        probe.admission = "waiting";
        if (
          key &&
          gate &&
          !organization &&
          gate.keys.size === 1 &&
          !gate.probe &&
          !hasActiveQueue(gate)
        ) {
          gate.probe = "checking";
          probe.observed = { key, gate };
        }
      }
      if (!gate || probe?.observed?.gate === gate) {
        if (probe) {
          probe.admission = { scope };
        }
        if (retryDeadline && !inherited) {
          retryDeadline.pendingUntil = undefined;
        }
        return;
      }
      await waitAtGate(gate, {
        priority,
        maxRetryDelayMs: options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
        provider: model.provider,
        model: model.id,
        retryDeadline: retryDeadline?.pendingUntil,
        signal,
        onWait,
      });
      if (probe?.admission === "waiting") {
        probe.admission = { scope };
      }
      if (retryDeadline) {
        retryDeadline.pendingUntil = undefined;
      }
    },
    // Observation can outlive consumption; never capture request options or its signal.
    observe:
      key && !inherited
        ? observeProviderRateLimit.bind(undefined, scope, key, model.provider)
        : undefined,
  };
}

function observeProviderRateLimit(
  scope: string,
  key: string,
  provider: string,
  message: AssistantMessage,
): void {
  if (message.stopReason !== "error" || message.retryAfterMs === null) {
    return;
  }
  const sharedTpm = hasOrganizationTpmRateLimitEvidence(message.errorMessage);
  if (!sharedTpm && !isRateLimitErrorMessage(message.errorMessage ?? "")) {
    return;
  }
  // Explicit organization limits are not candidates for early checks, even when they
  // don't qualify for the short-window TPM queue or identify an organization to merge.
  const sharedScope = hasSharedRateLimitEvidence(message.errorMessage);
  const existing = gates.get(key);
  // Even a new 429 below the ordinary gate threshold contradicts an in-flight check.
  if (existing && sharedScope) {
    existing.probe = "shared";
  } else if (existing?.probe === "checking") {
    existing.probe = "superseded";
  }
  const delay =
    message.retryAfterMs ??
    resolveRetryAfterMs(message.errorMessage, Date.now(), message.errorBody) ??
    1_000;
  if (!Number.isFinite(delay) || (!sharedTpm && delay <= 60_000)) {
    return;
  }
  const org = message.errorMessage?.match(/\bin organization\s+(\S+)\s+on tokens per min/i)?.[1];
  const orgKey = org ? `${scope}:org:${sha256Hex(org)}` : undefined;
  const gate: Gate = existing ?? {
    keys: new Set([key]),
    providers: new Set(),
    retryAt: 0,
    nextAt: 0,
    expiresAt: 0,
    queue: [],
  };
  gate.providers.add(provider);
  gates.set(key, gate);
  const orgGate = orgKey ? gates.get(orgKey) : undefined;
  if (orgGate && orgGate !== gate) {
    merge(gate, orgGate);
  }
  if (orgKey) {
    gate.keys.add(orgKey);
    gates.set(orgKey, gate);
  }
  if (sharedScope || orgKey) {
    gate.probe = "shared";
  }
  gate.retryAt = Math.max(gate.retryAt, monotonicNow() + Math.max(0, delay));
  // Successful traffic must not perpetuate recovery pacing indefinitely.
  gate.expiresAt = gate.retryAt + 60_000;
  // A longer floor can remove waiters whose configured delay cap it exceeds.
  for (const waiter of gate.queue.slice()) {
    notify(waiter);
  }
  schedule(gate);
}
