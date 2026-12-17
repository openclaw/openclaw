import { randomUUID } from "node:crypto";
import { CHANNEL_INGRESS_RETENTION_DEFAULTS } from "openclaw/plugin-sdk/channel-outbound";
import { validateJsonSchemaValue } from "openclaw/plugin-sdk/json-schema-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { asOptionalRecord as record } from "openclaw/plugin-sdk/string-coerce-runtime";
import { preflightCallbackOrigin, resolveMcpEventSourceOptions } from "./config.js";
import {
  CALLBACK_PREFIX,
  createSigningSecret,
  parseEventCatalog,
  parseSubscriptionResult,
} from "./protocol.js";
import {
  McpEventsSourceAuthority,
  SourceRevokedError,
  isAuthorityUnavailable,
  type SourceBinding,
} from "./source-authority.js";
import {
  createMcpEventsState,
  type McpEventsState,
  type QueuedEvent,
  type SubscriptionBinding,
} from "./state.js";
import type { EventSourceSnapshot, McpEventsDependencies } from "./types.js";

/** JSON-RPC code SEP-3415 assigns to HeaderMismatch. */
const HEADER_MISMATCH_CODE = -32020;

function readRoutingFailure(error: unknown): SubscriptionBinding["lastErrorDetail"] {
  const failure = record(error);
  if (failure?.kind !== "invalid_routing_argument" && failure?.kind !== "invalid_routing_schema") {
    return undefined;
  }
  const detail: NonNullable<SubscriptionBinding["lastErrorDetail"]> = { reason: failure.kind };
  if (typeof failure.argument === "string") {
    detail.argument = failure.argument.slice(0, 128);
  }
  if (typeof failure.header === "string") {
    detail.header = failure.header.slice(0, 64);
  }
  return detail;
}

/** Raised when the event type a binding names is hidden because its annotation is invalid. */
class RoutingSchemaError extends Error {
  readonly kind = "invalid_routing_schema";
  constructor(
    readonly argument: string,
    readonly header: string | undefined,
  ) {
    super("MCP event type has an invalid x-mcp-header annotation");
  }
}

/** The entry the request owner adds to `events/list` for an event type it left out, if it names `name`. */
function readExcludedEventType(
  list: unknown,
  name: string,
): { argument: string; header?: string } | undefined {
  const entries = record(list)?.excludedEventTypes;
  if (!Array.isArray(entries)) {
    return undefined;
  }
  for (const entry of entries) {
    const excluded = record(entry);
    if (excluded?.name === name && typeof excluded.argument === "string") {
      return {
        argument: excluded.argument.slice(0, 128),
        ...(typeof excluded.header === "string" ? { header: excluded.header.slice(0, 64) } : {}),
      };
    }
  }
  return undefined;
}

type LiveBinding = SourceBinding & {
  /** Set after HeaderMismatch so the next attempt re-reads the event type before it subscribes. */
  staleDefinition?: boolean;
  renewOnRestore?: boolean;
  pending?: Promise<void>;
  writes: Promise<void>;
};
const REQUEST_TTL_MS = 60 * 60_000;
const ROTATION_WINDOW_MS = 5 * 60_000;
const MAX_CLEANUP_RETRIES = 8;

type Queue = ReturnType<McpEventsState["openQueue"]>;
type Drain = ReturnType<OpenClawPluginApi["runtime"]["state"]["openChannelIngressDrain"]>;
type AccountQueue = { queue: Queue; drain: Drain; admission: Promise<void>; lastPrunedAt?: number };
const DRAIN_RETRY_MS = 1_000;

export class McpEventsService {
  private readonly accounts = new Map<string, AccountQueue>();
  private drainWork?: Promise<void>;
  private drainRetryMs = DRAIN_RETRY_MS;
  private readonly state: McpEventsState;
  readonly authority: McpEventsSourceAuthority;
  readonly bindings = new Map<string, LiveBinding>();
  private readonly signal: AbortSignal;
  private readonly scheduled = new Map<
    string,
    ReturnType<McpEventsDependencies["scheduler"]["schedule"]>
  >();
  private readonly work = new Set<Promise<unknown>>();
  initialization: "restoring" | "reconciling" | "ready" = "restoring";
  private reconcileWork?: Promise<void>;
  private reconcileRequested = false;
  readonly unavailable = new Map<string, { source: EventSourceSnapshot; attempts: number }>();

  constructor(readonly deps: McpEventsDependencies) {
    this.state = createMcpEventsState(deps.runtime);
    this.authority = new McpEventsSourceAuthority(deps.prepareSource, this.assertService);
    this.signal = deps.scheduler.signal;
  }

  get now() {
    return this.deps.scheduler.now();
  }
  assertService = () => {
    if (this.signal.aborted) {
      throw new SourceRevokedError("MCP Events service stopped");
    }
  };
  track<T>(promise: Promise<T>): Promise<T> {
    this.work.add(promise);
    void promise.finally(() => this.work.delete(promise)).catch(() => {});
    return promise;
  }
  private schedule(id: string, atMs: number, run: () => Promise<unknown>, earliest = false) {
    if (this.signal.aborted) {
      return;
    }
    this.scheduled.set(
      id,
      this.deps.scheduler.schedule({
        id,
        atMs,
        mode: earliest ? "earliest" : "replace",
        run: async () => {
          this.scheduled.delete(id);
          await this.track(run());
        },
      }),
    );
  }

  private cancelScheduled(id: string) {
    this.scheduled.get(id)?.cancel();
    this.scheduled.delete(id);
  }

  mutate(
    binding: LiveBinding,
    update: (facts: SubscriptionBinding) => void,
    assertCurrent = this.authority.guard(binding),
  ) {
    const write = binding.writes.then(async () => {
      assertCurrent();
      const next = { ...binding.facts };
      update(next);
      next.updatedAt = this.now;
      await this.state.withCurrent({ assertCurrent }).register(next.bindingId, next);
      binding.facts = next;
    });
    binding.writes = write.catch(() => {});
    return write;
  }

  async start(): Promise<void> {
    await preflightCallbackOrigin(this.deps.config.callbackOrigin, this.signal);
    this.assertService();
    for (const { value: facts } of await this.state.bindings.entries()) {
      if (facts.status === "revoked" && !facts.cleanupPending) {
        await this.state.withCurrent({ assertCurrent: this.assertService }).delete(facts.bindingId);
        continue;
      }
      this.bindings.set(facts.bindingId, {
        facts,
        renewOnRestore: facts.status === "active" && facts.failures === 0,
        live: facts.status !== "revoked",
        writes: Promise.resolve(),
      });
      this.account(facts.accountId);
    }
    this.initialization = "reconciling";
    await this.reconcile();
    this.requestDrain();
  }

  async stop(): Promise<void> {
    this.deps.scheduler.beginClose();
    this.scheduled.clear();
    for (const binding of this.bindings.values()) {
      binding.live = false;
    }
    await Promise.allSettled(this.work);
    await Promise.all([...this.bindings.values()].map((binding) => binding.writes));
    for (const account of this.accounts.values()) {
      await account.admission;
      await account.drain.waitForIdle();
      account.drain.dispose();
    }
    for (const binding of this.bindings.values()) {
      binding.source?.dispose();
    }
  }

  requestReconcile() {
    if (this.signal.aborted) {
      return;
    }
    if (this.initialization === "restoring" || this.reconcileWork) {
      this.reconcileRequested = true;
      return;
    }
    this.schedule("reconcile", this.now, () => this.reconcile(), true);
  }

  reconcile(): Promise<void> {
    if (this.initialization === "restoring") {
      return Promise.reject(new Error("MCP Events subscription state is still restoring"));
    }
    if (this.reconcileWork) {
      return this.reconcileWork;
    }
    const run = this.reconcileSources();
    this.reconcileWork = run;
    void run
      .finally(() => {
        this.reconcileWork = undefined;
        if (this.reconcileRequested) {
          this.reconcileRequested = false;
          this.requestReconcile();
        }
      })
      .catch(() => {});
    return this.track(run);
  }

  private async reconcileSources() {
    const sources = await this.deps.cron.readEventSources();
    this.assertService();
    this.initialization = "ready";
    const desired = new Map(
      sources.filter((source) => source.enabled).map((source) => [source.jobId, source]),
    );
    for (const binding of this.bindings.values()) {
      const source = desired.get(binding.facts.jobId);
      if (
        !source ||
        source.sourceIdentity !== binding.facts.sourceIdentity ||
        !binding.facts.callbackUrl.startsWith(this.deps.config.callbackOrigin + CALLBACK_PREFIX)
      ) {
        await this.revoke(binding);
      }
    }
    for (const [jobId, failed] of this.unavailable) {
      if (desired.get(jobId)?.sourceIdentity !== failed.source.sourceIdentity) {
        this.unavailable.delete(jobId);
        this.cancelScheduled("source:" + jobId);
      }
    }
    const started: Promise<void>[] = [];
    for (const source of desired.values()) {
      this.assertService();
      let binding = [...this.bindings.values()].find(
        (entry) =>
          entry.live &&
          entry.facts.jobId === source.jobId &&
          entry.facts.sourceIdentity === source.sourceIdentity,
      );
      try {
        if (!binding) {
          binding = await this.createBinding(source);
        } else {
          await this.authority.refresh(binding);
        }
        this.unavailable.delete(source.jobId);
        if (binding.pending) {
          continue;
        }
        if (binding.renewOnRestore || binding.facts.nextAttemptAt <= this.now) {
          started.push(this.begin(binding, this.refresh.bind(this, binding)));
        } else {
          this.armRefresh(binding);
        }
      } catch (error) {
        if (binding && !isAuthorityUnavailable(error)) {
          await this.revoke(binding, "source_unavailable");
        }
        this.retrySource(source);
      }
    }
    await Promise.allSettled(started);
    this.requestDrain();
    for (const binding of this.bindings.values()) {
      if (
        !binding.live &&
        binding.facts.cleanupPending &&
        binding.facts.nextAttemptAt <= this.now &&
        !binding.pending
      ) {
        await this.beginCleanup(binding);
      } else if (!binding.live) {
        this.armCleanup(binding);
      }
    }
  }

  private retrySource(source: EventSourceSnapshot) {
    const previous = this.unavailable.get(source.jobId);
    const attempts =
      previous?.source.sourceIdentity === source.sourceIdentity ? previous.attempts + 1 : 1;
    this.unavailable.set(source.jobId, { source, attempts });
    this.deps.logger.warn(
      "mcp-events: source unavailable; check MCP account, event filters, and callback reachability",
    );
    this.schedule(
      "source:" + source.jobId,
      this.now + Math.min(300_000, 1_000 * 2 ** Math.min(attempts, 9)),
      async () => {
        if (this.unavailable.get(source.jobId)?.source !== source) {
          return;
        }
        try {
          await this.reconcile();
        } catch {
          if (!this.signal.aborted) {
            this.retrySource(source);
          }
        }
      },
    );
  }

  private armRefresh(binding: LiveBinding, atMs = binding.facts.nextAttemptAt) {
    this.schedule("refresh:" + binding.facts.bindingId, atMs, async () => {
      if (binding.live && !binding.pending) {
        await this.begin(binding, this.refresh.bind(this, binding));
      }
    });
  }

  private async readDefinition(
    source: NonNullable<SourceBinding["source"]>,
    name: string,
    args: Record<string, unknown>,
  ) {
    let cursor: string | undefined;
    const seen = new Set<string>();
    let excluded: ReturnType<typeof readExcludedEventType>;
    for (let page = 0; page < 100; page++) {
      const list = await source.request("events/list", cursor ? { cursor } : {}, this.signal);
      const catalog = parseEventCatalog(list);
      source.assertCurrent();
      excluded ??= readExcludedEventType(list, name);
      const definition = catalog.events.find((event) => event.name === name);
      if (definition) {
        if (validateJsonSchemaValue({ schema: definition.inputSchema, value: args }).ok) {
          return definition;
        }
        break;
      }
      if (!catalog.nextCursor) {
        break;
      }
      if (seen.has(catalog.nextCursor)) {
        throw new Error("MCP event catalog cursor repeated");
      }
      seen.add(catalog.nextCursor);
      cursor = catalog.nextCursor;
    }
    if (excluded) {
      // The server's event type is present but its x-mcp-header annotation breaks the transport
      // rules, so the catalog left it out. Say which annotation to correct, never a value.
      throw new RoutingSchemaError(excluded.argument, excluded.header);
    }
    throw new Error("MCP event or subscription arguments are unavailable");
  }

  private async createBinding(snapshot: EventSourceSnapshot): Promise<LiveBinding> {
    const options = resolveMcpEventSourceOptions(snapshot.options);
    const source = await this.deps.prepareSource({ ...snapshot, serverName: options.serverName });
    try {
      const discovered = record(await source.request("server/discover", {}, this.signal));
      source.assertCurrent();
      const capabilities = record(discovered?.capabilities);
      if (
        !discovered ||
        !Array.isArray(discovered.supportedVersions) ||
        !discovered.supportedVersions.includes("2026-07-28") ||
        !capabilities ||
        !Object.hasOwn(capabilities, "events")
      ) {
        throw new Error("Configured MCP server does not advertise MCP 2.0 events");
      }
      const definition = await this.readDefinition(source, options.name, options.arguments);
      this.assertService();
      source.assertCurrent();
      const bindingId = randomUUID();
      const facts: SubscriptionBinding = {
        version: 1,
        bindingId,
        jobId: snapshot.jobId,
        sourceIdentity: snapshot.sourceIdentity,
        serverName: options.serverName,
        accountId: source.accountId,
        principalId: source.principalId,
        arguments: options.arguments,
        definition,
        callbackUrl: this.deps.config.callbackOrigin + CALLBACK_PREFIX + bindingId,
        secret: createSigningSecret(),
        status: "pending",
        cursor: null,
        cursorRevision: 0,
        truncated: false,
        nextAttemptAt: this.now,
        failures: 0,
        cleanupPending: false,
        updatedAt: this.now,
      };
      const binding: LiveBinding = { facts, source, live: true, writes: Promise.resolve() };
      await this.state
        .withCurrent({ assertCurrent: this.authority.guard(binding) })
        .register(bindingId, facts);
      this.authority.guard(binding)();
      this.bindings.set(bindingId, binding);
      this.account(facts.accountId);
      return binding;
    } catch (error) {
      source.dispose();
      throw error;
    }
  }

  private begin(binding: LiveBinding, run: () => Promise<void>) {
    if (binding.pending) {
      return binding.pending;
    }
    const pending = run();
    binding.pending = pending;
    this.track(pending).catch(() =>
      this.deps.logger.warn("mcp-events: subscription state unavailable; retry remains pending"),
    );
    void pending
      .finally(() => {
        binding.pending = undefined;
      })
      .catch(() => {});
    return pending;
  }

  private async refresh(binding: LiveBinding) {
    const earlyRenewal = binding.renewOnRestore && binding.facts.nextAttemptAt > this.now;
    binding.renewOnRestore = false;
    let retryAt: number | undefined;
    try {
      await this.authority.refresh(binding);
      const source = binding.source!;
      const guard = this.authority.guard(binding);
      if (binding.facts.status === "active" || binding.staleDefinition) {
        const rotate = binding.facts.status === "active";
        const definition = await this.readDefinition(
          source,
          binding.facts.definition.name,
          binding.facts.arguments,
        );
        await this.mutate(binding, (facts) => {
          facts.definition = definition;
          if (rotate && !earlyRenewal) {
            facts.pendingSecret ??= createSigningSecret();
          }
        });
        binding.staleDefinition = false;
      }
      const secret = binding.facts.pendingSecret ?? binding.facts.secret;
      const cursorRevision = binding.facts.cursorRevision;
      guard();
      const response = await source.request(
        "events/subscribe",
        {
          name: binding.facts.definition.name,
          arguments: binding.facts.arguments,
          delivery: { mode: "webhook", url: binding.facts.callbackUrl, secret },
          cursor: binding.facts.cursor,
          ttlMs: REQUEST_TTL_MS,
        },
        this.signal,
        binding.facts.definition.inputSchema,
      );
      guard();
      const result = parseSubscriptionResult(response, this.now);
      await this.mutate(binding, (facts) => {
        facts.status = "active";
        facts.remoteId = result.id;
        facts.refreshBefore = result.refreshBefore;
        if (facts.secret !== secret) {
          facts.previousSecret = { value: facts.secret, until: this.now + ROTATION_WINDOW_MS };
        }
        facts.secret = secret;
        delete facts.pendingSecret;
        facts.cursor = facts.cursorRevision === cursorRevision ? result.cursor : facts.cursor;
        facts.truncated ||= result.truncated;
        facts.failures = 0;
        delete facts.lastError;
        delete facts.lastErrorDetail;
        const refreshAt =
          this.now + Math.max(1, Math.floor((result.refreshBefore - this.now) * 0.8));
        facts.nextAttemptAt = earlyRenewal ? Math.min(facts.nextAttemptAt, refreshAt) : refreshAt;
      });
    } catch (error) {
      if (!binding.live || this.signal.aborted) {
        return;
      }
      // SEP-3415: after HeaderMismatch the server's event type may have changed, so re-list it.
      const routingFailure = readRoutingFailure(error);
      if (record(error)?.code === HEADER_MISMATCH_CODE || routingFailure) {
        binding.staleDefinition = true;
      }
      if (error instanceof SourceRevokedError) {
        await this.revoke(binding, "source_unavailable");
        return;
      }
      try {
        this.authority.guard(binding)();
      } catch (guardError) {
        if (!isAuthorityUnavailable(guardError)) {
          await this.revoke(binding, "source_unavailable");
          return;
        }
      }
      const assertBindingCurrent = () => {
        this.assertService();
        if (!binding.live || this.bindings.get(binding.facts.bindingId) !== binding) {
          throw new SourceRevokedError("MCP event binding retired");
        }
      };
      const nextAttemptAt =
        this.now + Math.min(300_000, 1_000 * 2 ** Math.min(binding.facts.failures, 8));
      retryAt = nextAttemptAt;
      await this.mutate(
        binding,
        (facts) => {
          facts.failures++;
          facts.lastError = "subscribe_failed";
          if (routingFailure) {
            facts.lastErrorDetail = routingFailure;
          } else {
            delete facts.lastErrorDetail;
          }
          facts.nextAttemptAt = nextAttemptAt;
        },
        assertBindingCurrent,
      );
    } finally {
      if (binding.live) {
        this.armRefresh(binding, retryAt);
      }
    }
  }

  async revoke(binding: LiveBinding, reason?: SubscriptionBinding["lastError"]) {
    if (!binding.live && binding.facts.status === "revoked") {
      this.armCleanup(binding);
      return;
    }
    binding.live = false;
    this.cancelScheduled("refresh:" + binding.facts.bindingId);
    let retryAt = this.now;
    try {
      await this.mutate(
        binding,
        (facts) => {
          facts.status = "revoked";
          facts.cleanupPending = true;
          facts.retiredAt = this.now;
          facts.failures = 0;
          if (reason === undefined) {
            delete facts.lastError;
            delete facts.lastErrorDetail;
          } else {
            facts.lastError = reason;
            delete facts.lastErrorDetail;
          }
          facts.nextAttemptAt = this.now;
        },
        this.assertService,
      );
    } catch (error) {
      retryAt = this.now + 1_000;
      throw error;
    } finally {
      this.armCleanup(binding, retryAt);
      if (reason === "source_unavailable") {
        this.requestReconcile();
      }
    }
  }

  private async forgetBinding(binding: LiveBinding) {
    const assertCurrent = () => {
      this.assertService();
      if (binding.live || this.bindings.get(binding.facts.bindingId) !== binding) {
        throw new SourceRevokedError("Subscription cleanup owner changed");
      }
    };
    await this.state.withCurrent({ assertCurrent }).delete(binding.facts.bindingId);
    this.cancelScheduled("cleanup:" + binding.facts.bindingId);
    binding.source?.dispose();
    binding.source = undefined;
    this.bindings.delete(binding.facts.bindingId);
  }

  private cleanupExpiry(binding: LiveBinding) {
    return (
      binding.facts.refreshBefore ??
      (binding.facts.retiredAt ?? binding.facts.updatedAt) + REQUEST_TTL_MS + ROTATION_WINDOW_MS
    );
  }

  private armCleanup(binding: LiveBinding, retryAt = this.now) {
    if (binding.live || this.bindings.get(binding.facts.bindingId) !== binding) {
      return;
    }
    const deadline =
      binding.facts.status === "revoked" &&
      binding.facts.cleanupPending &&
      binding.facts.failures >= MAX_CLEANUP_RETRIES
        ? this.cleanupExpiry(binding)
        : binding.facts.status === "revoked"
          ? binding.facts.nextAttemptAt
          : this.now;
    this.schedule("cleanup:" + binding.facts.bindingId, Math.max(retryAt, deadline), async () => {
      await binding.pending?.catch(() => {});
      if (
        !this.signal.aborted &&
        !binding.live &&
        this.bindings.get(binding.facts.bindingId) === binding
      ) {
        await this.beginCleanup(binding);
      }
    });
  }

  private beginCleanup(binding: LiveBinding) {
    return this.begin(binding, async () => {
      const retryAt =
        this.now + Math.min(300_000, 1_000 * 2 ** Math.min(binding.facts.failures, 8));
      try {
        if (binding.facts.status !== "revoked") {
          await this.revoke(binding);
        }
        if (!binding.facts.cleanupPending || binding.facts.failures >= MAX_CLEANUP_RETRIES) {
          if (!binding.facts.cleanupPending || this.now >= this.cleanupExpiry(binding)) {
            await this.forgetBinding(binding);
          }
          return;
        }
        if (!binding.source) {
          throw new Error("Original account authority unavailable after restart");
        }
        await binding.source.unsubscribe(this.signal, binding.facts.definition.inputSchema);
        await this.mutate(
          binding,
          (facts) => {
            facts.cleanupPending = false;
            delete facts.lastError;
            delete facts.lastErrorDetail;
          },
          this.assertService,
        );
        await this.forgetBinding(binding);
      } catch {
        if (this.signal.aborted) {
          return;
        }
        await this.mutate(
          binding,
          (facts) => {
            facts.lastError = "cleanup_failed";
            delete facts.lastErrorDetail;
            facts.failures++;
            facts.nextAttemptAt = retryAt;
          },
          this.assertService,
        );
      } finally {
        this.armCleanup(binding, retryAt);
      }
    });
  }

  account(accountId: string): AccountQueue {
    const existing = this.accounts.get(accountId);
    if (existing) {
      return existing;
    }
    const queue = this.state.openQueue(accountId);
    if (!queue.listUnsettled || !queue.enqueueAuthorized) {
      throw new Error("MCP Events requires coherent durable ingress inspection; update OpenClaw");
    }
    const drain = this.deps.runtime.state.openChannelIngressDrain<QueuedEvent>({
      queue,
      abortSignal: this.signal,
      now: () => this.now,
      deriveLaneKey: (event) => event.payload.jobId,
      startLimit: 8,
      formatError: () => "MCP event admission failed; inspect source and automation diagnostics",
      onLog: (message) => this.deps.logger.warn(message),
      resolveNonRetryableFailure: (error) =>
        error instanceof SourceRevokedError
          ? {
              reason: "source_revoked",
              message: "The authored event source was removed, paused, or replaced",
            }
          : null,
      dispatchClaimedEvent: async (claim) => {
        const binding = this.bindings.get(claim.payload.payload.bindingId);
        if (!binding?.live) {
          throw new SourceRevokedError("MCP event source revoked");
        }
        try {
          await this.authority.refresh(binding);
          const assertCurrent = this.authority.guard(binding);
          assertCurrent();
          const { jobId, ...input } = claim.payload;
          const result = await this.deps.cron.runEvent(jobId, {
            ...input,
            claim: { queueName: claim.queueName, id: claim.id, token: claim.claim.token },
            assertCurrent,
          });
          if (result.kind === "invalidated") {
            throw new SourceRevokedError("MCP event source changed");
          }
          if (result.kind === "pending") {
            return { kind: "pending" };
          }
          return { kind: "transferred" };
        } catch (error) {
          if (isAuthorityUnavailable(error)) {
            return { kind: "pending" };
          }
          if (error instanceof SourceRevokedError) {
            await this.revoke(binding, "source_unavailable");
          }
          throw error;
        }
      },
    });
    const account = { queue, drain, admission: Promise.resolve() };
    this.accounts.set(accountId, account);
    return account;
  }

  requestDrain(jobId?: string) {
    if (
      this.signal.aborted ||
      (jobId && ![...this.bindings.values()].some((binding) => binding.facts.jobId === jobId))
    ) {
      return;
    }
    this.drainRetryMs = DRAIN_RETRY_MS;
    this.schedule("drain", this.now, () => this.drain(), true);
  }

  private drain(): Promise<void> {
    if (this.drainWork) {
      return this.drainWork;
    }
    const operation = (async () => {
      let backlog = false;
      try {
        for (const account of this.accounts.values()) {
          this.assertService();
          await account.drain.recoverStaleClaims();
          await account.drain.drainOnce();
          await account.drain.waitForIdle();
          if (
            account.lastPrunedAt === undefined ||
            this.now - account.lastPrunedAt >= CHANNEL_INGRESS_RETENTION_DEFAULTS.pruneIntervalMs
          ) {
            const { pruneIntervalMs: _interval, ...retention } = CHANNEL_INGRESS_RETENTION_DEFAULTS;
            await account.queue.prune({ ...retention, now: this.now });
            account.lastPrunedAt = this.now;
          }
          const unsettled = await account.queue.listUnsettled!();
          backlog ||= unsettled.pending.length > 0 || unsettled.claims.length > 0;
        }
      } catch {
        backlog = true;
        this.deps.logger.warn(
          "mcp-events: ingress inspection/admission unavailable; retained work will retry",
        );
      } finally {
        if (backlog && !this.signal.aborted) {
          this.schedule("drain", this.now + this.drainRetryMs, () => this.drain(), true);
          this.drainRetryMs = Math.min(30_000, this.drainRetryMs * 2);
        }
      }
    })();
    this.drainWork = operation;
    void operation
      .finally(() => {
        this.drainWork = undefined;
      })
      .catch(() => {});
    return this.track(operation);
  }
}
