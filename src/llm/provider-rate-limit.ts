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
  keys: Set<string>;
  providers: Set<string>;
  retryAt: number;
  nextAt: number;
  expiresAt: number;
  queue: Waiter[];
  timer?: ReturnType<typeof setTimeout>;
  probe?: "checking" | "superseded" | "shared";
};

type TargetedProbe = {
  matchesBearer: (sent: string) => boolean;
  admission?: "waiting" | { scope: string } | "sent" | "closed";
  observed?: { key: string; gate: Gate };
};

const state = resolveGlobalSingleton(Symbol.for("openclaw.providerRateLimit"), () => ({
  gates: new Map<string, Gate>(),
  waiterOrder: 0,
}));
const { gates } = state;
const admittedAccount = Symbol.for("openclaw.providerRateLimit.admittedAccount");
const admissionContext = new AsyncContext<{ pendingUntil?: number; probe?: TargetedProbe }>(
  Symbol.for("openclaw.providerRateLimit.retryDeadline"),
);

const admittedSendLimit = new AsyncContext<number>(
  Symbol.for("openclaw.providerRateLimit.sendLimit"),
);

/** The credential a request already paced at admission; its first physical fetch uses that slot. */
type AdmittedSend = { key?: string; consumed?: boolean };
const admittedFirstSend = new AsyncContext<AdmittedSend>(
  Symbol.for("openclaw.providerRateLimit.admittedFirstSend"),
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
  } catch {}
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
  } catch {}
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
 * Operator recovery for the given provider credentials only: end their learned floors and let the
 * limiter pace any queued sends. A credential is released only for the provider that owns it.
 * Shared limits, and gates another provider or credential also holds, keep their deadline.
 */
export function clearProviderRateLimitGates(
  targets: Iterable<{ provider: string; credential: string }>,
): void {
  const owned = new Set(
    Array.from(targets, ({ provider, credential }) =>
      JSON.stringify([provider, rateLimitKey("", undefined, credential)]),
    ),
  );
  for (const gate of new Set(gates.values())) {
    const held = [...gate.keys].flatMap((key) => {
      const at = key.indexOf(":credential:");
      return at < 0 ? [] : [key.slice(at)];
    });
    if (
      gate.probe === "shared" ||
      !held.length ||
      !held.every((key) =>
        [...gate.providers].every((provider) => owned.has(JSON.stringify([provider, key]))),
      )
    ) {
      continue;
    }
    if (!gate.queue.length) {
      if (gate.nextAt > monotonicNow()) {
        // Keep the reserved pacing slot; only the learned floor ends.
        gate.retryAt = monotonicNow();
        gate.expiresAt = gate.nextAt;
        schedule(gate);
        continue;
      }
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

export function waitForOrdinaryProviderSend(
  model: Pick<Model, "id" | "provider" | "baseUrl">,
  headers: HeadersInit | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): Promise<void> | undefined {
  const admitted = admittedFirstSend.getStore();
  if (!headers || admissionContext.getStore()?.probe || (!gates.size && !admitted?.key)) {
    return undefined;
  }
  const physical = headers instanceof Headers ? headers : new Headers(headers);
  const key = rateLimitKey(
    requestScope(model),
    physical.get("openai-organization"),
    physical.get("authorization"),
  );
  // The first fetch of an admitted request reuses the pacing slot taken at admission. A real
  // resend, or a send whose floor was raised after admission, still waits behind the queue.
  const firstSend = key !== undefined && admitted?.key === key && !admitted.consumed;
  if (firstSend) {
    admitted.consumed = true;
  }
  const gate = key ? gates.get(key) : undefined;
  if (!gate || (gate.retryAt <= monotonicNow() && (firstSend || !hasActiveQueue(gate)))) {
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

export function createProviderRateLimitRequest<T extends SimpleStreamOptions>(
  model: Pick<Model, "id" | "provider" | "baseUrl" | "headers">,
  options: T & { [admittedAccount]?: string },
) {
  const { scope, key, organization } = requestIdentity(model, options);
  const signal = options?.signal;
  const inherited = key !== undefined && options?.[admittedAccount] === key;
  const retryDeadline = admissionContext.getStore();
  const admittedOptions = key && !inherited ? { ...options, [admittedAccount]: key } : options;
  const admitted: AdmittedSend = {};

  return {
    runWithSendLimit<R>(run: (options: T) => R): R {
      const inheritedLimit = inherited ? admittedSendLimit.getStore() : undefined;
      const limit = sendWaitLimit(
        options.maxRetryDelayMs ?? inheritedLimit,
        clampPositiveTimerTimeoutMs(options.timeoutMs),
        getModelTransportContext(),
      );
      return admittedSendLimit.run(Math.min(limit, inheritedLimit ?? Infinity), () =>
        admittedFirstSend.run(admitted, () => run(admittedOptions)),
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
      if (key && !inherited) {
        admitted.key = key;
      }
      if (probe?.admission === "waiting") {
        probe.admission = { scope };
      }
      if (retryDeadline) {
        retryDeadline.pendingUntil = undefined;
      }
    },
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
  const sharedScope = hasSharedRateLimitEvidence(message.errorMessage);
  const existing = gates.get(key);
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
  gate.expiresAt = gate.retryAt + 60_000;
  for (const waiter of gate.queue.slice()) {
    notify(waiter);
  }
  schedule(gate);
}
