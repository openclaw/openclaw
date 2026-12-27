import type { ErrorShape, SessionsMessagesSubscribeParams } from "@openclaw/gateway-protocol";
import { normalizeAgentIdStrict } from "@openclaw/normalization-core/agent-id";
import { generateUUID } from "@openclaw/normalization-core/uuid";
import { racePromiseWithAbortSignal, raceWithTimeout } from "@openclaw/retry";
import {
  GatewayProtocolRequestTimeoutError,
  type GatewayProtocolRequestOptions,
} from "./protocol-request.js";
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, resolveSafeTimeoutDelayMs } from "./timeouts.js";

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
  onApprovalRecovery?: (pending: Promise<unknown>) => void | Promise<void>;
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
    onSent?: (sentAt: number) => void;
    cleanupByCaller?: boolean;
    approvals?: Promise<boolean>;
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
  sent?: boolean;
  shareUntil?: number;
  deadline?: number;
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
  earlyApproval?: { signal: AbortSignal; request?: Promise<GatewaySessionMessageSubscription> };
  cleanupRequired?: PendingSubscription;
  repair?: (replay: unknown) => void;
  backgroundCleanup?: boolean;
  cleanupRegistrations?: Set<() => void>;
  release: Promise<void> | null;
  releasing?: GatewaySessionMessageSubscription;
};

type SessionMessageSubscriptionOwner = {
  coordinator: GatewaySessionMessageSubscriptionCoordinator;
  entry: SessionMessageSubscriptionEntry;
  signal?: AbortSignal;
};

export type GatewaySessionMessageSubscriptionCoordinatorOptions = {
  keysEquivalent?: (left: string, right: string) => boolean;
};

function isSentTimeout(error: unknown) {
  return error instanceof GatewayProtocolRequestTimeoutError && error.requestSent;
}

function openingTimeout(timeoutMs = 0, requestSent = false): never {
  const method = "sessions.messages.subscribe";
  throw new GatewayProtocolRequestTimeoutError({ method, timeoutMs, requestSent });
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
    const { opening } = options;
    const waiter: PendingSubscription = {
      ...options,
      deadline: opening?.deadline,
      opening: opening && { ...opening, approvals: opening.approvals?.catch(() => false) },
    };
    const agentId = waiter.agentId?.trim() || null;
    const scopeAgentId = normalizedAgentScope(agentId);
    const signal = waiter.signal;
    const narration = waiter.mode === "narration";
    const includeApprovals = waiter.includeApprovals === true;
    const includeLiveToolOutput = waiter.includeLiveToolOutput === true;
    const now = performance.now();
    const joinDeadline = now + DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
    const timeout = () => openingTimeout(Math.max(0, (waiter.deadline ?? now) - now), waiter.sent);
    const bounded = <T>(work: Promise<T>) => {
      if (waiter.deadline === undefined) {
        return racePromiseWithAbortSignal(work, signal);
      }
      const delay = resolveSafeTimeoutDelayMs(waiter.deadline - performance.now(), { minMs: 0 });
      return raceWithTimeout(work, delay, timeout, { signal });
    };
    const sharing = (entry: SessionMessageSubscriptionEntry) => {
      const pending = [...entry.pending];
      const owner = pending.find((listener) => listener.opening);
      const replay = entry.approvalRequest;
      const approval = replay && (includeApprovals || replay.ready === entry.ready);
      const early = signal && entry.earlyApproval?.signal === signal;
      const shared = owner || approval || early || entry.plainFallback;
      if (!opening && (shared || pending.some((listener) => listener.deadline !== undefined))) {
        waiter.deadline = joinDeadline;
      }
      return owner;
    };

    let entry: SessionMessageSubscriptionEntry;
    let needsAdmission = false;
    while (true) {
      signal?.throwIfAborted();
      if (waiter.deadline !== undefined && waiter.deadline <= performance.now()) {
        timeout();
      }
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
          sharing(provisional);
          await bounded((provisional.plainFallback ?? provisional.ready).catch(() => undefined));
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
      const replay = existing.approvalRequest;
      const owner = sharing(existing);
      const upgrade = includeApprovals || includeLiveToolOutput || (!narration && existing.mode);
      const separate =
        opening ||
        (owner &&
          (owner.signal ||
            (owner.shareUntil ?? Infinity) < joinDeadline ||
            (existing.admission !== "pending" && upgrade)));
      const blocking = existing.release ?? (separate && (replay?.ready ?? existing.wireRequest));
      if (!blocking) {
        entry = existing;
        if (entry.admission === "uncertain" && !entry.pending.size) {
          needsAdmission = true;
          entry.plainFallback = null;
        }
        entry.requestedKeys.add(normalizedKey);
        break;
      }
      await bounded<unknown>(blocking.catch(() => undefined));
    }

    const joining = !opening && waiter.deadline !== undefined;
    const interrupted = entry.repair && !entry.includeApprovals && (opening || joining);
    entry.pending.add(waiter);
    try {
      if (needsAdmission) {
        entry.ready = includeApprovals
          ? this.#startApprovalRequest(entry, waiter, true)
          : this.#requestSubscribe(entry, { waiter });
        void entry.ready.catch(() => undefined);
      }
      const capability = this.#acquireCapability(entry, waiter);
      const result = await (joining && !needsAdmission ? bounded(capability) : capability);
      signal?.throwIfAborted();
      if (!waiter.sent && waiter.deadline !== undefined && waiter.deadline <= performance.now()) {
        timeout();
      }
      if (
        (!narration && entry.mode === "narration") ||
        (includeLiveToolOutput && !entry.includeLiveToolOutput)
      ) {
        const queued = joining && entry.wireRequest;
        const upgrade = this.#requestSubscribe(entry, { waiter });
        await (queued ? bounded(upgrade) : upgrade);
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
      if (includeApprovals) {
        entry.earlyApproval = undefined;
      }
      entry.handles.add(subscription);
      sessionMessageSubscriptionOwners.set(subscription, {
        coordinator: this,
        entry,
        signal: opening ? signal : undefined,
      });
      return subscription;
    } catch (error) {
      const renewal =
        includeApprovals &&
        entry.includeApprovals &&
        entry.handles.size &&
        !waiter.initialHistory &&
        (narration || !entry.mode) &&
        (!includeLiveToolOutput || entry.includeLiveToolOutput);
      if (
        (signal && entry.earlyApproval?.signal === signal) ||
        (interrupted && entry.admission === "uncertain") ||
        ((opening || joining) && !renewal && isSentTimeout(error))
      ) {
        entry.admission = "uncertain";
        entry.cleanupRequired ??= waiter;
      }
      throw error;
    } finally {
      entry.pending.delete(waiter);
      const cleanup = entry.cleanupRequired;
      const cleanupByCaller = entry.handles.size && cleanup?.opening?.cleanupByCaller;
      const reconcile =
        entry.wireRequest ||
        ((entry.plainFallback || waiter.deadline !== undefined) && entry.admission === "active");
      if (signal?.aborted && entry.admission === "active" && !this.#retired) {
        await this.#cleanup(entry, waiter.retainFailedCleanup, Boolean(opening));
      } else if (!entry.pending.size && (reconcile || (cleanup && !cleanupByCaller))) {
        entry.plainFallback = null;
        const retain = cleanup?.retainFailedCleanup ?? waiter.retainFailedCleanup;
        void this.#cleanup(entry, retain).catch(() => undefined);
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

  abandon(subscription: GatewaySessionMessageSubscription, retain?: RetainFailedCleanup): void {
    const owner = sessionMessageSubscriptionOwners.get(subscription);
    if (owner?.coordinator === this) {
      this.#finishRelease(owner.entry, subscription);
      void this.#cleanup(owner.entry, retain, true, owner.signal).catch(() => undefined);
    }
  }

  #cleanup(
    entry: SessionMessageSubscriptionEntry,
    retainFailedCleanup?: RetainFailedCleanup,
    recovery = true,
    departed?: AbortSignal,
  ) {
    const reset = entry.cleanupRequired || (departed && departed === entry.earlyApproval?.signal);
    if (reset && entry.pending.size) {
      entry.cleanupRequired = { retainFailedCleanup };
      return Promise.resolve();
    }
    entry.cleanupRequired = undefined;
    const reconcile = async (retry = false): Promise<void> => {
      if (reset) {
        entry.earlyApproval = undefined;
        while (entry.release || entry.wireRequest) {
          await Promise.allSettled([entry.release, entry.wireRequest]);
        }
      }
      if (!reset || entry.pending.size || !this.#entries.has(entry)) {
        entry.backgroundCleanup = recovery;
        return this.#release(entry);
      }
      entry.admission = "uncertain";
      const owners = [...entry.handles];
      const retired = this.#requestMessages(entry, undefined, true).catch((error: unknown) => {
        if (!owners.length || !isSentTimeout(error)) {
          throw error;
        }
      });
      const { promise, resolve } = Promise.withResolvers<unknown>();
      entry.repair = resolve;
      try {
        const approvals = owners.filter((owner) => owner.includeApprovals);
        entry.includeApprovals = approvals.length > 0;
        if (owners.length) {
          void Promise.allSettled(
            approvals.map(async (owner) => {
              const read = promise.then((value) =>
                entry.handles.has(owner) && entry.releasing !== owner ? value : undefined,
              );
              await owner.onApprovalRecovery?.(read);
            }),
          );
          await Promise.all([retired, this.#requestSubscribe(entry, { repair: resolve })]);
        } else {
          await retired;
          if (entry.repair === resolve) {
            this.#clearCleanupRegistrations(entry);
            this.#entries.delete(entry);
          }
        }
      } catch (error) {
        if (entry.repair !== resolve || this.#retired) {
          return;
        }
        entry.repair = undefined;
        entry.admission = "uncertain";
        if (retry || !owners.length) {
          entry.earlyApproval ??= departed && { signal: departed };
          throw error;
        }
        return reconcile(true);
      } finally {
        resolve(undefined);
      }
    };
    return reconcile().catch((error: unknown) => {
      if (retainFailedCleanup && !this.#retired) {
        const retry = () => (entry.admission === "uncertain" ? reconcile(true) : Promise.resolve());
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
    const { entry, signal } = owner;
    if (signal && entry.earlyApproval?.signal === signal && entry.handles.size > 1) {
      const restored = this.#cleanup(entry, undefined, true, signal);
      return restored.then(() => this.#release(entry, subscription));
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
    const waitForWire = !subscription && entry.wireRequest !== null;
    const remaining = [...entry.handles].filter((handle) => handle !== subscription);
    if (
      this.#retired ||
      (!waitForWire &&
        entry.admission === "active" &&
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
        return this.#release(entry, subscription);
      });
      entry.release = tracked;
      entry.releasing = subscription;
      return tracked;
    }

    const removeEntry = remaining.length === 0;
    const recovery = !subscription && entry.backgroundCleanup;
    const request = removeEntry
      ? this.#requestMessages(entry, undefined, recovery)
      : this.#requestSubscribe(entry, { releasing: subscription, recovery });
    const tracked = request
      .then(
        () => {
          this.#finishRelease(entry, subscription);
          if (removeEntry) {
            entry.repair = undefined;
            this.#clearCleanupRegistrations(entry);
            this.#entries.delete(entry);
          }
        },
        (error: unknown) => {
          if (!subscription || (removeEntry && isSentTimeout(error))) {
            entry.repair = undefined;
            entry.admission = "uncertain";
          }
          throw error;
        },
      )
      .finally(() => {
        if (entry.release === tracked) {
          entry.releasing = undefined;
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
          entry.ready = entry.plainFallback;
        }
        return entry.plainFallback;
      }
      return entry.ready;
    }
    if (entry.approvalRequest) {
      entry.approvalRequest.waiters.add(waiter);
      if (!waiter.opening && waiter.deadline !== undefined) {
        return entry.approvalRequest.ready.catch((error: unknown) => {
          const live = entry.pending.has(waiter) && !waiter.signal?.aborted;
          const left = (waiter.deadline ?? 0) > performance.now();
          if (!live || !left || waiter.sent || !isSentTimeout(error)) {
            throw error;
          }
          return entry.approvalRequest
            ? this.#acquireCapability(entry, waiter)
            : this.#startApprovalRequest(entry, waiter, true);
        });
      }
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
      repair?: SessionMessageSubscriptionEntry["repair"];
    } = {},
  ): Promise<SessionMessageSubscriptionResponse> {
    const send = async (): Promise<SessionMessageSubscriptionResponse> => {
      options.waiter?.signal?.throwIfAborted();
      if (this.#retired) {
        throw new Error("Session message subscription belongs to a replaced Gateway connection");
      }
      const deadline = (w: PendingSubscription) => w.deadline ?? Infinity;
      const current = (w: PendingSubscription) =>
        entry.pending.has(w) && !w.signal?.aborted && deadline(w) > performance.now();
      const replay =
        options.replay &&
        [...options.replay].filter(current).toSorted((a, b) => deadline(b) - deadline(a));
      if (replay?.length === 0) {
        if (entry.approvalRequest?.waiters === options.replay) {
          entry.approvalRequest = null;
        }
        return { key: entry.key };
      }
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
      if (
        !replay &&
        !initialHistory &&
        entry.admission === "active" &&
        entry.mode === mode &&
        entry.includeLiveToolOutput === includeLiveToolOutput
      ) {
        return { key: entry.key };
      }
      entry.repair = options.repair ?? (entry.includeApprovals ? entry.repair : undefined);
      const result = await this.#requestMessages(entry, {
        mode,
        includeApprovals,
        includeLiveToolOutput,
        initialHistory,
        owner: historyOwner ?? replay?.[0],
        background: Boolean(options.repair || options.recovery),
      });
      if (options.repair && (entry.release || entry.wireRequest)) {
        await Promise.allSettled([entry.release, entry.wireRequest]);
      }
      if (options.repair && (entry.repair !== options.repair || this.#retired)) {
        return { key: entry.key };
      }
      entry.repair?.(result?.approvalReplay);
      entry.repair = options.repair;
      const response = result ?? null;
      const responseKey = response && "key" in response ? response.key : undefined;
      entry.key =
        typeof responseKey === "string" && responseKey.trim() ? responseKey.trim() : entry.key;
      if (entry.admission !== "active") {
        entry.ready = Promise.resolve({ key: entry.key });
        if (entry.plainFallback && !entry.cleanupRequired?.opening) {
          entry.cleanupRequired = undefined;
        }
      }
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
    if (options.repair) {
      return send();
    }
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
      owner?: PendingSubscription;
      background: boolean;
    },
    background = subscription?.background,
  ): Promise<GatewaySessionMessageSubscription> {
    const agentId = entry.key === "global" ? (entry.ownerAgentId ?? entry.agentId) : entry.agentId;
    const { initialHistory, includeLiveToolOutput, owner } = subscription ?? {};
    const { opening, signal } = owner ?? {};
    const early = entry.earlyApproval;
    entry.earlyApproval = early && { signal: early.signal };
    if (
      early?.request &&
      signal === early.signal &&
      !opening &&
      !initialHistory &&
      owner?.includeApprovals &&
      entry.mode === subscription?.mode &&
      entry.includeLiveToolOutput === includeLiveToolOutput
    ) {
      return early.request.catch((error: unknown) => {
        if (this.#retired || signal.aborted || !entry.pending.has(owner)) {
          throw error;
        }
        return this.#requestMessages(entry, subscription);
      });
    }
    const limit = DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
    const remaining = (owner?.deadline ?? Infinity) - performance.now();
    if (remaining <= 0) {
      openingTimeout();
    }
    const start = initialHistory && !owner?.sent ? opening?.onSent : undefined;
    const budget = Math.min(opening?.timeoutMs ?? limit, start ? Infinity : remaining);
    const onSent = () => {
      if (!owner) {
        for (const pending of entry.pending) {
          pending.sent ||= !pending.includeApprovals;
        }
      } else if (!owner.sent) {
        owner.sent = true;
        start?.(performance.now());
        if (signal && subscription && !subscription.includeApprovals) {
          void opening?.approvals?.then((allowed) => {
            if (allowed && !this.#retired && !signal.aborted && entry.pending.has(owner)) {
              const request = this.#requestMessages(entry, {
                mode: subscription.mode,
                includeLiveToolOutput: subscription.includeLiveToolOutput,
                includeApprovals: true,
                owner: { signal },
                background: true,
              });
              entry.earlyApproval = { signal, request };
              void request.catch(() => undefined);
            }
          });
        }
      }
    };
    const timeoutMs = Number.isFinite(budget) ? budget : limit;
    if (owner && opening) {
      owner.shareUntil = performance.now() + Math.min(remaining, timeoutMs);
    }
    const fixed = Number.isFinite(remaining) && (initialHistory || entry.admission === "active");
    const freshWindow = opening ? "afterHello" : true;
    const initialHistoryResponseWindow = fixed
      ? start !== undefined && { beforeHelloMs: remaining }
      : freshWindow;
    const notify = start || fixed || (opening && signal) || entry.plainFallback;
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
        initialHistory: subscription?.initialHistory,
      },
      {
        timeoutMs,
        ...((opening || background) && signal ? { signal, retainSentResultOnAbort: true } : {}),
        ...(opening || background ? { background: true } : {}),
        ...(notify ? { onSent } : {}),
        ...(initialHistory ? { initialHistoryResponseWindow } : {}),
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
