import type { ErrorShape, SessionsMessagesSubscribeParams } from "@openclaw/gateway-protocol";
import { normalizeAgentIdStrict } from "@openclaw/normalization-core/agent-id";
import { generateUUID } from "@openclaw/normalization-core/uuid";
import { raceWithTimeout } from "@openclaw/retry";
import {
  GatewayProtocolRequestTimeoutError,
  type GatewayProtocolRequestOptions,
} from "./protocol-request.js";
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "./timeouts.js";

export type GatewaySessionMessageRequestClient = {
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    options?: GatewayProtocolRequestOptions & { background?: true },
  ): Promise<T>;
};

export type GatewaySessionMessageSubscription = {
  key: string;
  agentId?: string | null;
  mode?: "narration";
  includeApprovals?: true;
  includeLiveToolOutput?: true;
  approvalReplay?: unknown;
  initialHistory?: GatewaySessionInitialHistoryResult;
};

export type GatewaySessionInitialHistoryResult =
  | { ok: true; payload: unknown }
  | { ok: false; error: ErrorShape };

type RetainFailedCleanup = (retry: () => Promise<void>) => () => void;

export type GatewaySessionMessageSubscriptionOptions = {
  agentId?: string | null;
  mode?: "narration";
  includeApprovals?: boolean;
  includeLiveToolOutput?: boolean;
  initialHistory?: SessionsMessagesSubscribeParams["initialHistory"];
  opening?: {
    timeoutMs?: number;
    deadline?: number;
    onSent?: () => void;
    cleanupByCaller?: boolean;
  };
  retainFailedCleanup?: RetainFailedCleanup;
  signal?: AbortSignal;
};

type SessionMessageSubscriptionResponse = {
  key: string;
  approvalReplay?: unknown;
};

type PendingSubscription = GatewaySessionMessageSubscriptionOptions & {
  historyResult?: GatewaySessionInitialHistoryResult;
};

type SessionMessageSubscriptionEntry = {
  subscriptionId: string;
  key: string;
  requestedKeys: Set<string>;
  agentId: string | null;
  scopeAgentId: string | null;
  ownerAgentId: string | null;
  ready: Promise<SessionMessageSubscriptionResponse>;
  approvalRequest: {
    ready: Promise<SessionMessageSubscriptionResponse>;
    waiters: Set<PendingSubscription>;
  } | null;
  plainFallback: Promise<SessionMessageSubscriptionResponse> | null;
  wireRequest: Promise<SessionMessageSubscriptionResponse> | null;
  mode?: "narration";
  includeApprovals: boolean;
  includeLiveToolOutput: boolean;
  admission: "pending" | "active" | "uncertain";
  handles: Set<GatewaySessionMessageSubscription>;
  pending: Set<PendingSubscription>;
  cleanupRequired?: PendingSubscription;
  cleanupRegistrations?: Set<() => void>;
  release: Promise<void> | null;
  releasing?: GatewaySessionMessageSubscription;
};

type SessionMessageSubscriptionOwner = {
  coordinator: GatewaySessionMessageSubscriptionCoordinator;
  entry: SessionMessageSubscriptionEntry;
};

export type GatewaySessionMessageSubscriptionCoordinatorOptions = {
  keysEquivalent?: (left: string, right: string) => boolean;
};

function isSentTimeout(error: unknown) {
  return error instanceof GatewayProtocolRequestTimeoutError && error.requestSent;
}

function openingTimeout(): never {
  throw new GatewayProtocolRequestTimeoutError({
    method: "sessions.messages.subscribe",
    timeoutMs: 0,
    requestSent: false,
  });
}

function normalizedAgentScope(agentId: string | null): string | null {
  if (!agentId) {
    return null;
  }
  const normalized = normalizeAgentIdStrict(agentId);
  return normalized.ok ? normalized.value : agentId;
}

export class GatewaySessionMessageSubscriptionCoordinator {
  readonly #client: GatewaySessionMessageRequestClient;
  #keysEquivalent?: (left: string, right: string) => boolean;
  readonly #entries = new Set<SessionMessageSubscriptionEntry>();
  #retired = false;

  constructor(
    client: GatewaySessionMessageRequestClient,
    options: GatewaySessionMessageSubscriptionCoordinatorOptions = {},
  ) {
    this.#client = client;
    this.#keysEquivalent = options.keysEquivalent;
  }

  configure(options: GatewaySessionMessageSubscriptionCoordinatorOptions = {}): this {
    const matcher = options.keysEquivalent;
    if (!matcher || matcher === this.#keysEquivalent) {
      return this;
    }
    if (this.#keysEquivalent || this.#entries.size > 0) {
      throw new Error("Session message key equivalence cannot change for an active connection");
    }
    this.#keysEquivalent = matcher;
    return this;
  }

  async acquire(
    key: string,
    options: GatewaySessionMessageSubscriptionOptions = {},
  ): Promise<GatewaySessionMessageSubscription> {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new Error("Session message subscription requires a session key");
    }
    const waiter: PendingSubscription = { ...options };
    const agentId = waiter.agentId?.trim() || null;
    const scopeAgentId = normalizedAgentScope(agentId);
    const signal = waiter.signal;
    const narration = waiter.mode === "narration";
    const includeApprovals = waiter.includeApprovals === true;
    const includeLiveToolOutput = waiter.includeLiveToolOutput === true;
    const { opening } = waiter;
    const waitForOwner = (work: Promise<unknown>) => {
      const deadline = opening?.deadline;
      const settled = work.catch(() => undefined);
      return deadline === undefined
        ? settled
        : raceWithTimeout(settled, deadline - performance.now(), openingTimeout, { signal });
    };

    let entry: SessionMessageSubscriptionEntry;
    let needsAdmission = false;
    while (true) {
      signal?.throwIfAborted();
      if (this.#retired) {
        throw new Error("Session message subscription belongs to a replaced Gateway connection");
      }
      const existing = [...this.#entries].find((candidate) => {
        return (
          candidate.scopeAgentId === scopeAgentId &&
          ([...candidate.requestedKeys].some((requestedKey) =>
            this.#areKeysEquivalent(requestedKey, normalizedKey),
          ) ||
            (candidate.key !== "global" && this.#areKeysEquivalent(candidate.key, normalizedKey)))
        );
      });
      if (!existing) {
        const provisional = [...this.#entries].find(
          (candidate) =>
            candidate.scopeAgentId === scopeAgentId &&
            candidate.admission === "pending" &&
            this.#couldShareCanonicalIdentity(candidate.key, normalizedKey),
        );
        if (provisional) {
          await waitForOwner(provisional.plainFallback ?? provisional.ready);
          continue;
        }
        entry = {
          subscriptionId: generateUUID(),
          key: normalizedKey,
          requestedKeys: new Set([normalizedKey]),
          agentId,
          scopeAgentId,
          ownerAgentId: null,
          ready: Promise.resolve({ key: normalizedKey }),
          approvalRequest: null,
          plainFallback: null,
          wireRequest: null,
          includeApprovals: false,
          includeLiveToolOutput: false,
          admission: "pending",
          handles: new Set(),
          pending: new Set(),
          release: null,
        };
        this.#entries.add(entry);
        needsAdmission = true;
        break;
      }
      const retryAdmission = existing.admission === "uncertain" && !existing.pending.size;
      if (opening && retryAdmission && !existing.handles.size) {
        existing.release = null;
      }
      const replay = existing.approvalRequest;
      const separate =
        opening ||
        (includeApprovals && replay && [...replay.waiters].some((owner) => owner.opening));
      const blocking = existing.release ?? (separate && (replay?.ready ?? existing.wireRequest));
      if (!blocking) {
        entry = existing;
        if (retryAdmission) {
          needsAdmission = true;
          entry.plainFallback = null;
        }
        entry.requestedKeys.add(normalizedKey);
        break;
      }
      await waitForOwner(blocking);
    }

    entry.pending.add(waiter);
    try {
      if (needsAdmission) {
        entry.ready = includeApprovals
          ? this.#startApprovalRequest(entry, waiter, true)
          : this.#requestSubscribe(entry, { waiter });
        void entry.ready.catch(() => undefined);
      }
      const result = await this.#acquireCapability(entry, waiter);
      signal?.throwIfAborted();
      if (
        (!narration && entry.mode === "narration") ||
        (includeLiveToolOutput && !entry.includeLiveToolOutput)
      ) {
        await this.#requestSubscribe(entry, { waiter });
        signal?.throwIfAborted();
      }
      if (this.#retired) {
        throw new Error("Session message subscription completed on a replaced Gateway connection");
      }

      const subscription: GatewaySessionMessageSubscription = {
        key: result.key,
        agentId,
        ...(waiter.historyResult ? { initialHistory: waiter.historyResult } : {}),
        ...(narration ? { mode: "narration" as const } : {}),
        ...(includeLiveToolOutput ? { includeLiveToolOutput: true as const } : {}),
        ...(includeApprovals
          ? {
              includeApprovals: true as const,
              ...(result.approvalReplay !== undefined
                ? { approvalReplay: result.approvalReplay }
                : {}),
            }
          : {}),
      };
      entry.handles.add(subscription);
      sessionMessageSubscriptionOwners.set(subscription, {
        coordinator: this,
        entry,
      });
      return subscription;
    } catch (error) {
      if (opening && isSentTimeout(error)) {
        entry.admission = "uncertain";
        if (!opening.cleanupByCaller) {
          entry.cleanupRequired ??= waiter;
        }
      }
      throw error;
    } finally {
      entry.pending.delete(waiter);
      if (signal?.aborted && entry.admission === "active" && !this.#retired) {
        await this.#cleanup(entry, waiter.retainFailedCleanup, Boolean(opening));
      } else if (!entry.pending.size && entry.cleanupRequired) {
        void this.#cleanup(entry, entry.cleanupRequired.retainFailedCleanup).catch(() => undefined);
      } else if (
        entry.admission === "pending" &&
        !entry.pending.size &&
        !entry.handles.size &&
        !entry.release
      ) {
        this.#entries.delete(entry);
      }
    }
  }

  abandon(
    subscription: GatewaySessionMessageSubscription,
    retainFailedCleanup?: RetainFailedCleanup,
  ): void {
    const owner = sessionMessageSubscriptionOwners.get(subscription);
    if (owner?.coordinator === this) {
      this.#finishRelease(owner.entry, subscription);
      void this.#cleanup(owner.entry, retainFailedCleanup).catch(() => undefined);
    }
  }

  #cleanup(
    entry: SessionMessageSubscriptionEntry,
    retainFailedCleanup?: RetainFailedCleanup,
    recovery = true,
  ) {
    const reset = entry.cleanupRequired?.initialHistory;
    entry.cleanupRequired = undefined;
    const reconcile = async (retry = false): Promise<void> => {
      if (!reset || !entry.handles.size || entry.release || entry.pending.size || this.#retired) {
        return this.#release(entry, undefined, recovery);
      }
      entry.admission = "uncertain";
      const retired = this.#requestMessages(entry, undefined, true).catch((error: unknown) => {
        if (!isSentTimeout(error)) {
          throw error;
        }
      });
      const restored = this.#release(entry, undefined, true);
      try {
        await Promise.all([retired, restored]);
      } catch (error) {
        await Promise.allSettled([restored]);
        if (retry) {
          throw error;
        }
        return reconcile(true);
      }
    };
    return reconcile().catch((error: unknown) => {
      if (retainFailedCleanup && !this.#retired) {
        const retry = () =>
          reset || entry.admission === "uncertain" ? reconcile(true) : Promise.resolve();
        (entry.cleanupRegistrations ??= new Set()).add(retainFailedCleanup(retry));
      }
      throw error;
    });
  }

  release(subscription: GatewaySessionMessageSubscription): Promise<void> {
    const owner = sessionMessageSubscriptionOwners.get(subscription);
    if (!owner || owner.coordinator !== this) {
      return Promise.resolve();
    }
    return this.#release(owner.entry, subscription);
  }

  #release(
    entry: SessionMessageSubscriptionEntry,
    subscription?: GatewaySessionMessageSubscription,
    recovery = false,
  ): Promise<void> {
    if (!this.#entries.has(entry) || (subscription && !entry.handles.has(subscription))) {
      return Promise.resolve();
    }
    if (entry.release) {
      return entry.releasing === subscription
        ? entry.release
        : entry.release
            .catch(() => undefined)
            .then(() => this.#release(entry, subscription, recovery));
    }
    const waitForWire = !subscription && entry.wireRequest !== null;
    const remaining = [...entry.handles].filter((handle) => handle !== subscription);
    if (
      this.#retired ||
      (!waitForWire &&
        (!recovery || entry.admission === "active") &&
        remaining.length > 0 &&
        (entry.mode === "narration" || remaining.some((handle) => handle.mode !== "narration")) &&
        (!entry.includeLiveToolOutput || remaining.some((handle) => handle.includeLiveToolOutput)))
    ) {
      this.#finishRelease(entry, subscription);
      return Promise.resolve();
    }
    if (entry.pending.size > 0 || waitForWire) {
      const tracked = Promise.allSettled([
        entry.ready,
        entry.approvalRequest?.ready,
        entry.wireRequest,
      ]).then(() => {
        if (entry.release === tracked) {
          entry.release = null;
        }
        return this.#release(entry, subscription, recovery);
      });
      entry.release = tracked;
      entry.releasing = subscription;
      return tracked;
    }

    const removeEntry = remaining.length === 0;
    if (recovery && entry.admission === "uncertain") {
      entry.includeApprovals = remaining.some((handle) => handle.includeApprovals === true);
    }
    const request = removeEntry
      ? this.#requestMessages(entry, undefined, recovery)
      : this.#requestSubscribe(entry, { releasing: subscription, recovery });
    const tracked = request
      .then(
        () => {
          if (entry.release !== tracked) {
            return;
          }
          this.#finishRelease(entry, subscription);
          if (removeEntry) {
            this.#clearCleanupRegistrations(entry);
            this.#entries.delete(entry);
          }
        },
        (error: unknown) => {
          if (entry.release !== tracked) {
            return;
          }
          if (!subscription) {
            entry.admission = "uncertain";
          }
          throw error;
        },
      )
      .finally(() => {
        if (entry.release === tracked) {
          entry.release = null;
        }
      });
    entry.release = tracked;
    entry.releasing = subscription;
    return tracked;
  }

  reset(): void {
    this.#retired = true;
    for (const entry of this.#entries) {
      this.#clearCleanupRegistrations(entry);
      for (const subscription of entry.handles) {
        this.#finishRelease(entry, subscription);
      }
    }
    this.#entries.clear();
  }

  #acquireCapability(
    entry: SessionMessageSubscriptionEntry,
    waiter: PendingSubscription,
  ): Promise<SessionMessageSubscriptionResponse> {
    if (!waiter.includeApprovals) {
      if (entry.approvalRequest?.ready === entry.ready) {
        if (!entry.plainFallback) {
          const approvalRequest = entry.ready;
          entry.plainFallback = approvalRequest.catch(async (error: unknown) => {
            if (
              this.#retired ||
              ![...entry.pending].some(
                (pending) => !pending.includeApprovals && !pending.signal?.aborted,
              )
            ) {
              throw error;
            }
            const result = await this.#requestSubscribe(entry);
            entry.ready = Promise.resolve(result);
            return result;
          });
        }
        return entry.plainFallback;
      }
      return entry.ready;
    }
    if (entry.approvalRequest) {
      entry.approvalRequest.waiters.add(waiter);
      return entry.approvalRequest.ready;
    }

    return this.#startApprovalRequest(entry, waiter);
  }

  #startApprovalRequest(
    entry: SessionMessageSubscriptionEntry,
    waiter: PendingSubscription,
    initial = false,
  ): Promise<SessionMessageSubscriptionResponse> {
    const waiters = new Set([waiter]);
    const subscribe = () => this.#requestSubscribe(entry, { replay: waiters });
    const request = initial ? subscribe() : entry.ready.then(subscribe);
    const ready = request.finally(() => {
      if (entry.approvalRequest?.ready === ready) {
        entry.approvalRequest = null;
      }
    });
    entry.approvalRequest = { ready, waiters };
    return ready;
  }

  #requestSubscribe(
    entry: SessionMessageSubscriptionEntry,
    options: {
      waiter?: PendingSubscription;
      replay?: Set<PendingSubscription>;
      releasing?: GatewaySessionMessageSubscription;
      recovery?: boolean;
    } = {},
  ): Promise<SessionMessageSubscriptionResponse> {
    const send = async (): Promise<SessionMessageSubscriptionResponse> => {
      options.waiter?.signal?.throwIfAborted();
      if (this.#retired) {
        throw new Error("Session message subscription belongs to a replaced Gateway connection");
      }
      const replay =
        options.replay && [...options.replay].filter((waiter) => !waiter.signal?.aborted);
      if (replay?.length === 0) {
        if (entry.approvalRequest?.waiters === options.replay) {
          entry.approvalRequest = null;
        }
        return { key: entry.key };
      }
      const historyOwner =
        options.waiter ?? replay?.find((waiter) => waiter.initialHistory) ?? replay?.[0];
      const includeApprovals =
        replay !== undefined ||
        (entry.includeApprovals && (entry.admission === "active" || entry.handles.size > 0));
      let includeLiveToolOutput = false;
      let hasFullOwner = false;
      for (const pending of entry.pending) {
        if (!pending.signal?.aborted) {
          includeLiveToolOutput ||= pending.includeLiveToolOutput === true;
          hasFullOwner ||= pending.mode !== "narration";
        }
      }
      for (const handle of entry.handles) {
        if (handle !== options.releasing) {
          includeLiveToolOutput ||= handle.includeLiveToolOutput === true;
          hasFullOwner ||= handle.mode !== "narration";
        }
        if (includeLiveToolOutput && hasFullOwner) {
          break;
        }
      }
      const mode = hasFullOwner ? undefined : "narration";
      if (
        !replay &&
        !historyOwner?.initialHistory &&
        entry.admission === "active" &&
        entry.mode === mode &&
        entry.includeLiveToolOutput === includeLiveToolOutput
      ) {
        return { key: entry.key };
      }
      const interest = { mode, includeApprovals, includeLiveToolOutput, historyOwner } as const;
      const response = await this.#requestMessages(entry, interest, options.recovery);
      if (typeof response?.key === "string") {
        entry.key = response.key.trim() || entry.key;
      }
      if (entry.admission === "uncertain") {
        entry.ready = Promise.resolve({ key: entry.key });
      }
      entry.admission = "active";
      this.#clearCleanupRegistrations(entry);
      const responseAgentId = response?.agentId;
      entry.ownerAgentId = normalizedAgentScope(
        (typeof responseAgentId === "string" ? responseAgentId : null) ??
          entry.ownerAgentId ??
          entry.scopeAgentId,
      );
      entry.mode = mode;
      entry.includeApprovals = includeApprovals;
      entry.includeLiveToolOutput = includeLiveToolOutput;
      if (historyOwner && response?.initialHistory) {
        historyOwner.historyResult ??= response.initialHistory;
      }
      return {
        key: entry.key,
        ...(response && "approvalReplay" in response
          ? { approvalReplay: response.approvalReplay }
          : {}),
      };
    };
    const request = entry.wireRequest ? entry.wireRequest.then(send, send) : send();
    const tracked = request.finally(() => {
      if (entry.wireRequest === tracked) {
        entry.wireRequest = null;
      }
    });
    entry.wireRequest = tracked;
    return tracked;
  }

  #requestMessages(
    entry: SessionMessageSubscriptionEntry,
    subscription?: {
      mode?: "narration";
      includeApprovals: boolean;
      includeLiveToolOutput: boolean;
      historyOwner?: PendingSubscription;
    },
    recovery = false,
  ) {
    const agentId = entry.key === "global" ? (entry.ownerAgentId ?? entry.agentId) : entry.agentId;
    const owner = subscription?.historyOwner;
    const initialHistory = owner?.initialHistory;
    const opening = owner?.opening;
    let timeoutMs = opening?.timeoutMs ?? DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
    if (opening?.deadline !== undefined) {
      const remaining = opening.deadline - performance.now();
      if (remaining <= 0) {
        openingTimeout();
      }
      timeoutMs = Math.min(timeoutMs, remaining);
    }
    const bounded =
      opening && Number.isFinite(timeoutMs) && (initialHistory || owner.includeLiveToolOutput);
    return this.#client.request<
      SessionMessageSubscriptionResponse & {
        agentId?: string | null;
        initialHistory?: GatewaySessionInitialHistoryResult;
      }
    >(
      subscription ? "sessions.messages.subscribe" : "sessions.messages.unsubscribe",
      {
        subscriptionId: entry.subscriptionId,
        key: entry.key,
        agentId: agentId || undefined,
        mode: subscription?.mode,
        includeApprovals: subscription?.includeApprovals || undefined,
        includeLiveToolOutput: subscription?.includeLiveToolOutput || undefined,
        initialHistory,
      },
      {
        timeoutMs: !bounded
          ? DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS
          : initialHistory
            ? timeoutMs
            : Math.min(timeoutMs, DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS),
        ...(bounded || recovery ? { background: true, onSent: opening?.onSent } : {}),
        ...(initialHistory ? { initialHistoryResponseWindow: bounded ? "afterHello" : true } : {}),
      },
    );
  }

  #clearCleanupRegistrations(entry: SessionMessageSubscriptionEntry): void {
    if (!entry.cleanupRegistrations) {
      return;
    }
    for (const unregister of entry.cleanupRegistrations) {
      unregister();
    }
    entry.cleanupRegistrations = undefined;
  }

  #finishRelease(
    entry: SessionMessageSubscriptionEntry,
    subscription?: GatewaySessionMessageSubscription,
  ): void {
    if (subscription) {
      sessionMessageSubscriptionOwners.delete(subscription);
      entry.handles.delete(subscription);
    }
  }

  #areKeysEquivalent(left: string, right: string): boolean {
    return left === right || this.#keysEquivalent?.(left, right) === true;
  }

  #couldShareCanonicalIdentity(left: string, right: string): boolean {
    const leftBody = left.replace(/^agent:[^:]+:/i, "").toLowerCase();
    const rightBody = right.replace(/^agent:[^:]+:/i, "").toLowerCase();
    return (
      leftBody === rightBody ||
      leftBody === "main" ||
      rightBody === "main" ||
      leftBody === "global" ||
      rightBody === "global"
    );
  }
}

const sessionMessageSubscriptionOwners = new WeakMap<
  GatewaySessionMessageSubscription,
  SessionMessageSubscriptionOwner
>();

const sessionMessageSubscriptionCoordinators = new WeakMap<
  GatewaySessionMessageRequestClient,
  GatewaySessionMessageSubscriptionCoordinator
>();

export function getGatewaySessionMessageSubscriptionCoordinator(
  client: GatewaySessionMessageRequestClient,
  options: GatewaySessionMessageSubscriptionCoordinatorOptions = {},
): GatewaySessionMessageSubscriptionCoordinator {
  const existing = sessionMessageSubscriptionCoordinators.get(client);
  if (existing) {
    return existing.configure(options);
  }
  const coordinator = new GatewaySessionMessageSubscriptionCoordinator(client, options);
  sessionMessageSubscriptionCoordinators.set(client, coordinator);
  return coordinator;
}

export function resetGatewaySessionMessageSubscriptionCoordinator(
  client: GatewaySessionMessageRequestClient,
): void {
  sessionMessageSubscriptionCoordinators.get(client)?.reset();
  sessionMessageSubscriptionCoordinators.delete(client);
}

export function releaseGatewaySessionMessageSubscription(
  subscription: GatewaySessionMessageSubscription,
): Promise<void> {
  return (
    sessionMessageSubscriptionOwners.get(subscription)?.coordinator.release(subscription) ??
    Promise.resolve()
  );
}
