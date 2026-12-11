import type { ErrorShape, SessionsMessagesSubscribeParams } from "@openclaw/gateway-protocol";
import { normalizeAgentIdStrict } from "@openclaw/normalization-core/agent-id";
import { generateUUID } from "@openclaw/normalization-core/uuid";
import type { GatewayProtocolRequestOptions } from "./protocol-request.js";
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "./timeouts.js";

export type GatewaySessionMessageRequestClient = {
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    options?: GatewayProtocolRequestOptions,
  ): Promise<T>;
};

export type GatewaySessionMessageSubscription = {
  key: string;
  agentId?: string | null;
  mode?: "narration";
  includeApprovals?: true;
  includeLiveToolOutput?: true;
  approvalReplay?: unknown;
  /** One-shot snapshot owned by the acquisition that requested it. */
  initialHistory?: GatewaySessionInitialHistoryResult;
};

export type GatewaySessionInitialHistoryResult =
  | { ok: true; payload: unknown }
  | { ok: false; error: ErrorShape };

export type GatewaySessionMessageSubscriptionOptions = {
  agentId?: string | null;
  retryArmId?: string;
  mode?: "narration";
  includeApprovals?: boolean;
  includeLiveToolOutput?: boolean;
  initialHistory?: SessionsMessagesSubscribeParams["initialHistory"];
  /** A waiting view can leave before joining or upgrading the shared observer. */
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
  retryArmId?: string;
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

function normalizedAgentScope(agentId: string | null): string | null {
  if (!agentId) {
    return null;
  }
  const normalized = normalizeAgentIdStrict(agentId);
  return normalized.ok ? normalized.value : agentId;
}

/**
 * Shared leases retain one wire observer ID. The Gateway combines independently
 * addressed observers; approval delivery upgrades the same owner.
 */
export class GatewaySessionMessageSubscriptionCoordinator {
  readonly #client: GatewaySessionMessageRequestClient;
  // Choose one matcher before the first lease; changing live aliases splits wire ownership.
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
    options: GatewaySessionMessageSubscriptionOptions & {
      retainFailedCleanup?: (retry: () => Promise<void>) => () => void;
    } = {},
  ): Promise<GatewaySessionMessageSubscription> {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new Error("Session message subscription requires a session key");
    }
    const { retainFailedCleanup, ...subscriptionOptions } = options;
    const waiter: PendingSubscription = subscriptionOptions;
    const agentId = waiter.agentId?.trim() || null;
    const scopeAgentId = normalizedAgentScope(agentId);
    const signal = waiter.signal;
    const narration = waiter.mode === "narration";
    const includeApprovals = waiter.includeApprovals === true;
    const includeLiveToolOutput = waiter.includeLiveToolOutput === true;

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
          candidate.retryArmId === waiter.retryArmId &&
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
          await (provisional.plainFallback ?? provisional.ready).catch(() => undefined);
          continue;
        }
        entry = {
          subscriptionId: waiter.retryArmId ?? generateUUID(),
          retryArmId: waiter.retryArmId,
          key: normalizedKey,
          requestedKeys: new Set([normalizedKey]),
          agentId,
          scopeAgentId: normalizedAgentScope(agentId),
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
      if (!existing.release) {
        entry = existing;
        if (entry.admission === "uncertain" && !entry.pending.size) {
          // Replace the same observer with current demand after unacknowledged cleanup.
          needsAdmission = true;
          entry.plainFallback = null;
        }
        entry.requestedKeys.add(normalizedKey);
        break;
      }
      // A final release must settle before a new owner decides whether the
      // same wire observer can be reused or must be subscribed again.
      await existing.release.catch(() => undefined);
    }

    entry.pending.add(waiter);
    try {
      if (needsAdmission) {
        entry.ready = includeApprovals
          ? this.#startApprovalRequest(entry, waiter, true)
          : this.#requestSubscribe(entry, { waiter });
        // Concurrent owners share this request without an unhandled side branch.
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
    } finally {
      entry.pending.delete(waiter);
      if (signal?.aborted && entry.admission === "active" && !this.#retired) {
        await this.#release(entry).catch((error: unknown) => {
          if (retainFailedCleanup && !this.#retired) {
            // The canceled caller receives no lease. Its facade can retry once it disposes.
            const retry = () =>
              entry.admission === "uncertain" ? this.#release(entry) : Promise.resolve();
            (entry.cleanupRegistrations ??= new Set()).add(retainFailedCleanup(retry));
          }
          throw error;
        });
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
  ): Promise<void> {
    if (!this.#entries.has(entry) || (subscription && !entry.handles.has(subscription))) {
      return Promise.resolve();
    }
    if (entry.release) {
      return entry.releasing === subscription
        ? entry.release
        : entry.release.catch(() => undefined).then(() => this.#release(entry, subscription));
    }
    // A shared request in flight may already contain the canceled viewer's demand.
    const waitForWire = !subscription && entry.wireRequest !== null;
    const remaining = [...entry.handles].filter((handle) => handle !== subscription);
    if (
      this.#retired ||
      (!waitForWire &&
        remaining.length > 0 &&
        (entry.mode === "narration" || remaining.some((handle) => handle.mode !== "narration")) &&
        (!entry.includeLiveToolOutput || remaining.some((handle) => handle.includeLiveToolOutput)))
    ) {
      this.#finishRelease(entry, subscription);
      return Promise.resolve();
    }
    if (entry.pending.size > 0 || waitForWire) {
      // Keep the final live handle until every provisional owner commits or
      // fails; otherwise a rejected approval upgrade or acquire orphans it.
      const tracked = Promise.allSettled([
        entry.ready,
        entry.approvalRequest?.ready,
        entry.wireRequest,
      ]).then(() => {
        if (entry.release === tracked) {
          entry.release = null;
        }
        return this.#release(entry, subscription);
      });
      entry.release = tracked;
      entry.releasing = subscription;
      return tracked;
    }

    // Both downgrade and unsubscribe retain the lease until acknowledged, so
    // rejected releases remain retryable on their original owner.
    const removeEntry = remaining.length === 0;
    const request = removeEntry
      ? this.#requestMessages(entry)
      : this.#requestSubscribe(entry, { releasing: subscription });
    const tracked = request
      .then(
        () => {
          this.#finishRelease(entry, subscription);
          if (removeEntry) {
            this.#clearCleanupRegistrations(entry);
            this.#entries.delete(entry);
          }
        },
        (error: unknown) => {
          if (!subscription) {
            // A canceled acquisition has no lease to retry its downgrade or unsubscribe.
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

  /** A reconnect retires leases without touching the next connection's observers. */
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
          // Approval authorization is stronger than transcript observation.
          // A concurrent plain owner must retry without approvals if the
          // first approval-only request is rejected by the Gateway.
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
    // Replays describe a moment in time. Share concurrent requests, but let
    // each later viewer retrieve the Gateway's current pending set.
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
        // A viewer reopening before this skipped request settles needs its own replay.
        if (entry.approvalRequest?.waiters === options.replay) {
          entry.approvalRequest = null;
        }
        return { key: entry.key };
      }
      // Replay is shared. Its optional snapshot belongs to the live caller whose query we send.
      const historyOwner = options.waiter ?? replay?.find((waiter) => waiter.initialHistory);
      const initialHistory = historyOwner?.initialHistory;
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
      // Queued capability changes sample current demand at dispatch, so one
      // pending inline observer cannot downgrade another committed observer.
      if (
        !replay &&
        !initialHistory &&
        entry.admission === "active" &&
        entry.mode === mode &&
        entry.includeLiveToolOutput === includeLiveToolOutput
      ) {
        return { key: entry.key };
      }
      // A lost acknowledgment can leave stale observation until a fresh subscribe or reconnect.
      const result = await this.#requestMessages(entry, {
        mode,
        includeApprovals,
        includeLiveToolOutput,
        initialHistory,
      });
      const response = result ?? null;
      const responseKey = response && "key" in response ? response.key : undefined;
      entry.key =
        typeof responseKey === "string" && responseKey.trim() ? responseKey.trim() : entry.key;
      entry.admission = "active";
      this.#clearCleanupRegistrations(entry);
      const responseAgentId = response && "agentId" in response ? response.agentId : undefined;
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
    // Approval replay and stream-mode changes replace the same wire observer.
    // Serializing them prevents a slow narration replay from undoing a full upgrade.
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
      initialHistory?: GatewaySessionMessageSubscriptionOptions["initialHistory"];
    },
  ) {
    const agentId = entry.key === "global" ? (entry.ownerAgentId ?? entry.agentId) : entry.agentId;
    return this.#client.request<
      SessionMessageSubscriptionResponse & {
        agentId?: string | null;
        initialHistory?: GatewaySessionInitialHistoryResult;
      }
    >(
      subscription ? "sessions.messages.subscribe" : "sessions.messages.unsubscribe",
      {
        subscriptionId: entry.subscriptionId,
        ...(subscription && entry.retryArmId ? { retryArmId: entry.retryArmId } : {}),
        key: entry.key,
        agentId: agentId || undefined,
        mode: subscription?.mode,
        includeApprovals: subscription?.includeApprovals || undefined,
        includeLiveToolOutput: subscription?.includeLiveToolOutput || undefined,
        initialHistory: subscription?.initialHistory,
      },
      { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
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
    // Main/global routing can replace its body with a configured alias. Folding
    // opaque peer IDs only over-serializes; it never merges distinct observers.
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
