import path from "node:path";
import type { Worker } from "node:worker_threads";
import { listAgentIds, tryResolveDefaultAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawPluginApi, PluginWorkAccessLifetime } from "openclaw/plugin-sdk/plugin-entry";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import {
  maintenancePrincipal,
  admitPrincipal,
  type KnowledgeAccessFacts,
  type Partition,
  type Principal,
  type PrincipalResolver,
  type VaultAccess,
} from "./access.js";
import { RegistryClient } from "./registry-client.js";
import { KnowledgeRestartError } from "./restart-error.js";
import { createStorageWorker } from "./storage-client.js";
import type { StorageOperations } from "./storage-host.js";
import { scopeKey } from "./storage-types.js";
import { bindingState, type RegistrySnapshot } from "./store-registry.js";
import { StoreRuntime } from "./store-runtime.js";
import {
  agentIdPattern,
  canonicalJson,
  effectiveBinding,
  coveringGrant,
  parseMembership,
  grantsRevision,
  readStoresSection,
  storesRevision,
  type ConversationGrants,
  type Membership,
  type Policy,
} from "./stores-config.js";
import type { GrantAccess, StoreState } from "./stores-contract.js";

const reloaded = () =>
  new KnowledgeRestartError(
    "service-reloaded",
    "Knowledge service was reloaded; retry the original request.",
  );
const reassigned = () =>
  new Error("This agent's knowledge store assignment changed; retry the original request.");
const denied = () =>
  new Error("Knowledge access unavailable: trusted agent/session authority is required.");
export type Opened =
  | { kind: "ready"; runtime: StoreRuntime; admit: () => VaultAccess; binding: string }
  | (Principal & {
      kind: Exclude<StoreState, "ready">;
      binding?: string;
      message: string;
    });
type Host = Pick<OpenClawPluginApi, "runtime" | "registerWorkAccessPolicy">;
type KnowledgeWorkAccessFacts = KnowledgeAccessFacts | { kind: "operation" };
const NO_GRANTS: ConversationGrants = Object.freeze({});
type RecallOperation =
  | "memoryCandidates"
  | "memoryIndex"
  | "gateIndex"
  | "gateCandidates"
  | "search";
type RecallInput<Op extends RecallOperation> = Parameters<StorageOperations[Op]>[2];

export class Stores {
  readonly registry: RegistryClient;
  private access!: PluginWorkAccessLifetime<KnowledgeWorkAccessFacts>;
  private readonly grantStops = new WeakMap<
    RegistrySnapshot,
    ReturnType<PluginWorkAccessLifetime<KnowledgeAccessFacts>["stopLostAccess"]>
  >();
  grantStop(snapshot: RegistrySnapshot) {
    return this.grantStops.get(snapshot) ?? Promise.resolve({ status: "stopped" as const });
  }
  onFirstUse?: () => void;
  private readonly runtimes = new Map<string, StoreRuntime>();
  private preparedWorker?: Worker;
  private readonly provisioning = new Map<string, Promise<RegistrySnapshot>>();
  private readonly fenced = new Set<string>();
  private memo?: Membership;
  private grantsMemo?: { revision: string; section: ConversationGrants };
  private loading?: Promise<RegistrySnapshot>;
  private syncing?: Promise<void>;
  private readonly lagging = new Set<string>();
  activeChange?: string;
  private epoch = 0;
  private current = true;
  private readonly stopping = new Set<Promise<void>>();
  constructor(
    readonly api: Host,
    readonly policy: Policy,
    private readonly changed: () => void,
  ) {
    api.registerWorkAccessPolicy<KnowledgeWorkAccessFacts>({
      version: 1,
      bindLifetime: (lifetime) => {
        this.access = lifetime;
      },
    });
    this.registry = new RegistryClient(
      () => path.join(api.runtime.state.resolveStateDir(), "knowledge"),
      (before, after) => {
        if (!before || grantsRevision(before.grants) === grantsRevision(after.grants)) {
          return;
        }
        const satisfies = (section: ConversationGrants, facts: KnowledgeWorkAccessFacts) => {
          if ("kind" in facts) {
            return false;
          }
          const grant = coveringGrant(section, facts.sessionKey);
          return grant === "read-write" || (grant === "read" && facts.access === "read");
        };
        try {
          this.grantStops.set(
            after,
            this.access
              .stopLostAccess(
                (facts) => satisfies(before.grants, facts) && !satisfies(after.grants, facts),
                "access-reduced",
              )
              .catch(() => ({ status: "unconfirmed" as const })),
          );
        } catch (error) {
          this.grantStops.set(after, Promise.resolve({ status: "unconfirmed" }));
          throw error;
        }
      },
    );
  }

  prepareStorageCode(): (() => Promise<void>) | undefined {
    if (this.registry.current || this.preparedWorker || !this.current) {
      return undefined;
    }
    const worker = createStorageWorker();
    this.preparedWorker = worker;
    const forget = () => {
      if (this.preparedWorker === worker) {
        this.preparedWorker = undefined;
      }
    };
    worker.once("error", forget);
    worker.once("exit", forget);
    return async () => {
      if (this.preparedWorker === worker) {
        forget();
        await worker.terminate();
      }
    };
  }
  admitOperation(): () => void {
    const epoch = this.epoch;
    const dependency = this.access.attach({ kind: "operation" });
    return () => {
      this.assertLive(epoch);
      this.registry.assertAvailable();
      dependency.assertActive();
    };
  }
  private takePreparedWorker = () => {
    const worker = this.preparedWorker;
    this.preparedWorker = undefined;
    return worker;
  };

  hostConfig() {
    return this.api.runtime.config.current();
  }
  agents(): string[] {
    return listAgentIds(this.hostConfig());
  }
  defaultAgent(): string | undefined {
    const config = this.hostConfig();
    const systemAgent = config.agents?.defaults?.systemAgent?.agentId;
    if (config.agents?.ownership === "explicit" && systemAgent?.trim()) {
      const agentId = normalizeAgentId(systemAgent);
      if (listAgentIds(config).includes(agentId)) {
        return agentId;
      }
    }
    return tryResolveDefaultAgentId(config);
  }
  membership(): Membership {
    const reconciled = this.registry.current?.reconciled;
    const revision = reconciled?.revision ?? storesRevision({});
    if (this.memo?.revision !== revision) {
      this.memo = parseMembership(reconciled ? JSON.parse(reconciled.section) : {});
    }
    return this.memo;
  }
  grants(): { revision: string; section: ConversationGrants } {
    this.registry.assertAvailable();
    const section = this.registry.current?.grants ?? NO_GRANTS;
    if (this.grantsMemo?.section !== section) {
      this.grantsMemo = { section, revision: grantsRevision(section) };
    }
    return this.grantsMemo;
  }
  readonly grantFor = (sessionKey: string): GrantAccess | undefined =>
    coveringGrant(this.grants().section, sessionKey);
  vaultFor(agentId: string): string | undefined {
    const binding = effectiveBinding(this.membership(), agentId);
    return binding && this.registry.current?.bindings[binding];
  }
  isFenced(agentId: string) {
    return this.fenced.has(agentId);
  }

  async ensure(signal?: AbortSignal): Promise<RegistrySnapshot> {
    const epoch = this.epoch;
    this.assertLive(epoch);
    signal?.throwIfAborted();
    const firstUse = this.onFirstUse;
    this.onFirstUse = undefined;
    firstUse?.();
    if (!this.registry.current || this.registry.failure) {
      this.loading ??= this.registry.load().finally(() => {
        this.loading = undefined;
      });
      await racePromiseWithAbortSignal(this.loading, signal, (aborted) => aborted.reason);
      signal?.throwIfAborted();
      this.assertLive(epoch);
    }
    if (this.activeChange) {
      return this.registry.current!;
    }
    const raw = readStoresSection(this.hostConfig()),
      revision = storesRevision(raw);
    const snapshot = this.registry.current!;
    if (!snapshot.pending && snapshot.reconciled?.revision === revision) {
      this.lagging.clear();
      return snapshot;
    }
    this.syncing ??= this.reconcile(raw, revision).finally(() => {
      this.syncing = undefined;
    });
    await racePromiseWithAbortSignal(this.syncing, signal, (aborted) => aborted.reason);
    this.assertLive(epoch);
    return this.registry.current!;
  }

  hasCurrentRegistry(): boolean {
    const snapshot = this.registry.current;
    return Boolean(
      snapshot &&
      !this.registry.failure &&
      !this.activeChange &&
      !snapshot.pending &&
      snapshot.reconciled?.revision === storesRevision(readStoresSection(this.hostConfig())),
    );
  }
  private async reconcile(raw: unknown, revision: string) {
    const pending = this.registry.current!.pending;
    if (pending) {
      const persisted = await this.persistedSection();
      const persistedRevision = storesRevision(persisted);
      const outcome =
        persistedRevision === pending.nextRevision
          ? "applied"
          : persistedRevision === pending.expectedRevision
            ? "not-applied"
            : "conflict";
      const rebind = pending.rebind !== null && namesSharer(persisted, pending.rebind);
      const before = this.membership();
      const settle = () =>
        this.registry.call(
          "settle",
          pending.requestId,
          outcome,
          outcome === "applied"
            ? "Applied (recovered after interruption)."
            : outcome === "not-applied"
              ? "Not applied: the configuration was never changed."
              : "Configuration changed outside this request; review assignments.",
          rebind,
        );
      if (outcome !== "applied") {
        await settle();
      } else {
        await this.cutover(
          changedAgents(before, parseMembership(JSON.parse(pending.nextSection)), this.agents()),
          settle,
        );
        return;
      }
    }
    if (
      this.lagging.has(revision) &&
      storesRevision(await this.persistedSection()) === this.registry.current!.reconciled?.revision
    ) {
      return;
    }
    this.lagging.clear();
    const before = this.membership(),
      next = parseMembership(raw);
    await this.cutover(changedAgents(before, next, this.agents()), () =>
      this.registry.call("reconcile", canonicalJson(raw), revision),
    );
  }
  expectLag(revision: string) {
    this.lagging.add(revision);
  }

  async persistedSection(): Promise<unknown> {
    let section: unknown,
      read = false;
    const probe = new Error("knowledge-stores-probe");
    try {
      await this.api.runtime.config.mutateConfigFile({
        afterWrite: { mode: "none", reason: "Knowledge reads the stores section" },
        mutate(draft) {
          section = structuredClone(readStoresSection(draft));
          read = true;
          throw probe;
        },
      });
    } catch (e) {
      if (e !== probe) {
        throw e;
      }
    }
    if (!read) {
      throw new Error("Could not read the persisted Knowledge stores configuration.");
    }
    return section;
  }

  async cutover(agents: Iterable<string>, apply: () => Promise<unknown>) {
    const affected = [...agents];
    for (const agent of affected) {
      this.fenced.add(agent);
    }
    try {
      const vaults = new Set(
        affected.map((agent) => this.vaultFor(agent)).filter((v): v is string => Boolean(v)),
      );
      await Promise.all(
        [...vaults].map((vaultId) => this.runtimes.get(vaultId)?.drain() ?? Promise.resolve()),
      );
      await apply();
    } finally {
      for (const agent of affected) {
        this.fenced.delete(agent);
      }
    }
    await this.retireUnused();
  }
  private async retireUnused() {
    const inUse = new Set(this.agents().map((agent) => this.vaultFor(agent)));
    await Promise.all(
      [...this.runtimes]
        .filter(([vaultId]) => !inUse.has(vaultId))
        .map(([vaultId, runtime]) => {
          this.runtimes.delete(vaultId);
          return runtime.retire();
        }),
    );
  }

  async open(
    resolvePrincipal: PrincipalResolver,
    options: { provision: boolean; cacheOnly?: boolean; signal?: AbortSignal },
    epoch = this.epoch,
  ): Promise<Opened> {
    if (options.cacheOnly) {
      if (!this.hasCurrentRegistry()) {
        throw new Error("Knowledge registry requires reconciliation.");
      }
    } else {
      await this.ensure(options.signal);
    }
    this.assertLive(epoch);
    const agentId = resolvePrincipal.prepareAgent?.() ?? resolvePrincipal().agentId;
    if (!agentIdPattern.test(agentId)) {
      throw denied();
    }
    if (this.fenced.has(agentId)) {
      throw reassigned();
    }
    const binding = effectiveBinding(this.membership(), agentId);
    if (!binding) {
      return {
        kind: "unavailable",
        ...resolvePrincipal(),
        message:
          "This agent's store assignment is invalid; review the Knowledge stores configuration.",
      };
    }
    let snapshot = this.registry.current!,
      state = bindingState(snapshot, binding, false);
    if (
      (state === "unprovisioned" || state === "initializing") &&
      options.provision &&
      !options.cacheOnly &&
      this.agents().includes(agentId)
    ) {
      snapshot = await this.provision(binding);
      state = bindingState(snapshot, binding, false);
    }
    if (state !== "ready") {
      return { kind: state, ...resolvePrincipal(), binding, message: stateMessage(state) };
    }
    const vaultId = snapshot.bindings[binding]!,
      runtime = this.runtime(vaultId);
    const admit = (): VaultAccess => {
      this.assertLive(epoch);
      const pinned = admitPrincipal(resolvePrincipal);
      if (pinned.principal.agentId !== agentId) {
        throw reassigned();
      }
      const facts = resolvePrincipal.facts?.(pinned.principal);
      const dependency = facts && this.access.attach(facts);
      const access: VaultAccess = {
        ...pinned.principal,
        signal: options.signal,
        assertCurrent: () => {
          this.assertLive(epoch);
          if (facts) {
            this.registry.assertAvailable();
          }
          dependency?.assertActive();
          pinned.assertActive();
          if (this.fenced.has(agentId) || this.vaultFor(agentId) !== vaultId || runtime.retired) {
            throw reassigned();
          }
        },
      };
      access.assertCurrent();
      return access;
    };
    return { kind: "ready", runtime, admit, binding };
  }
  async maintenanceTargets(): Promise<
    {
      binding: string;
      label: string;
      vaultId?: string;
      state: Exclude<StoreState, "ready"> | "ready";
    }[]
  > {
    const snapshot = await this.ensure(),
      membership = this.membership();
    const bindings = new Set<string>([
      ...this.agents()
        .filter((agent) => agentIdPattern.test(agent))
        .map((agent) => effectiveBinding(membership, agent))
        .filter((b): b is NonNullable<typeof b> => Boolean(b)),
      ...Object.keys(membership.section).map((key) => `named:${key}`),
    ]);
    const seen = new Set<string>(),
      targets: Awaited<ReturnType<Stores["maintenanceTargets"]>> = [];
    for (const binding of [...bindings].toSorted()) {
      // SAFETY: every binding here is an `agent:`- or `named:`-prefixed Binding built above.
      const [kind, key] = binding.split(/:(.*)/s) as [string, string];
      const label =
        kind === "named" ? (membership.section[key]?.label ?? key) : `${key} (agent store)`;
      const state = bindingState(snapshot, binding, false),
        vaultId = snapshot.bindings[binding];
      if (vaultId && seen.has(vaultId)) {
        continue;
      }
      if (vaultId) {
        seen.add(vaultId);
      }
      targets.push({ binding, label, state, ...(vaultId ? { vaultId } : {}) });
    }
    return targets;
  }
  openMaintenance(
    vaultId: string,
    scope: Partition,
    epoch = this.epoch,
  ): { runtime: StoreRuntime; access: VaultAccess } {
    this.assertLive(epoch);
    const bound = () => Object.values(this.registry.current?.bindings ?? {}).includes(vaultId);
    if (!bound() || !this.registry.current?.stores[vaultId]) {
      throw reassigned();
    }
    const runtime = this.runtime(vaultId);
    const access: VaultAccess = {
      ...maintenancePrincipal(scope),
      assertCurrent: () => {
        this.assertLive(epoch);
        if (!bound() || runtime.retired) {
          throw reassigned();
        }
      },
    };
    return { runtime, access };
  }
  async recallRead<Op extends RecallOperation>(
    vaultId: string,
    op: Op,
    caller: VaultAccess,
    ...input: RecallInput<Op> extends undefined ? [] : [RecallInput<Op>]
  ) {
    caller.assertCurrent();
    const owner = this.openMaintenance(vaultId, caller.scope);
    return owner.runtime.read(
      JSON.stringify([scopeKey(caller.scope), op, input]),
      caller.assertCurrent,
      (checkWaiters, seal) =>
        owner.runtime.client.call(
          op,
          {
            ...owner.access,
            onWorkerCheck: seal,
            assertCurrent() {
              checkWaiters();
              owner.access.assertCurrent();
            },
          },
          ...input,
        ),
      caller.signal,
    );
  }
  private provision(binding: string): Promise<RegistrySnapshot> {
    let attempt = this.provisioning.get(binding);
    if (!attempt) {
      attempt = this.registry
        .call("provision", binding)
        .finally(() => this.provisioning.delete(binding));
      this.provisioning.set(binding, attempt);
    }
    return attempt;
  }
  private runtime(vaultId: string): StoreRuntime {
    let runtime = this.runtimes.get(vaultId);
    if (!runtime) {
      const store = this.registry.current!.stores[vaultId]!;
      runtime = new StoreRuntime(
        {
          root: store.root,
          statePath: store.statePath,
          vaultId,
          publicationId: store.publicationId,
          writesEnabled: this.policy.writesEnabled,
          hubPercentile: this.policy.hubPercentile,
        },
        this.policy.operatorRead ? this.changed : undefined,
        this.takePreparedWorker,
      );
      this.runtimes.set(vaultId, runtime);
    }
    return runtime;
  }
  releaseIdle() {
    return this.retireUnused();
  }
  running(vaultId: string) {
    return this.runtimes.get(vaultId);
  }
  async drainAll() {
    await Promise.all([...this.runtimes.values()].map((runtime) => runtime.drain()));
  }

  get incarnation() {
    return this.epoch;
  }
  assertLive(epoch: number) {
    if (!this.current || epoch !== this.epoch) {
      throw reloaded();
    }
  }
  start() {
    ++this.epoch;
    this.current = true;
  }
  stop(settled: Promise<unknown> = Promise.resolve()): Promise<void> {
    this.onFirstUse = undefined;
    ++this.epoch;
    this.current = false;
    const runtimes = [...this.runtimes.values()];
    this.runtimes.clear();
    const stopped = Promise.allSettled([
      this.takePreparedWorker()?.terminate(),
      ...runtimes.map((runtime) => runtime.retire()),
      settled,
    ]).then(() => (this.current ? undefined : this.registry.close()));
    this.stopping.add(stopped);
    const forget = () => {
      this.stopping.delete(stopped);
    };
    stopped.then(forget, forget);
    return stopped;
  }
  async dispose(settled?: Promise<unknown>): Promise<void> {
    await Promise.all([this.stop(settled), ...this.stopping]);
    await this.registry.dispose();
  }
}

function namesSharer(section: unknown, rebind: { from: string; to: string }) {
  const key = rebind.to.slice("named:".length),
    agent = rebind.from.slice("agent:".length);
  const store =
    section && typeof section === "object"
      ? (section as Record<string, { agents?: unknown }>)[key] // SAFETY: non-null object (checked); agents verified below.
      : undefined;
  return Array.isArray(store?.agents) && store.agents.includes(agent);
}

export function changedAgents(before: Membership, after: Membership, known: string[]): Set<string> {
  const agents = new Set([
    ...known,
    ...before.assigned.keys(),
    ...before.invalid,
    ...after.assigned.keys(),
    ...after.invalid,
  ]);
  return new Set(
    [...agents].filter(
      (agent) => effectiveBinding(before, agent) !== effectiveBinding(after, agent),
    ),
  );
}

const STATE_MESSAGES: Record<Exclude<StoreState, "ready">, string> = {
  unprovisioned: "This store is created on first authorized use.",
  initializing: "This store is being created.",
  unavailable:
    "This store couldn't be opened; its files or database are missing. Recovery review is required.",
  "recovery-required": "The Knowledge store registry needs recovery review.",
};

function stateMessage(state: Exclude<StoreState, "ready">) {
  return STATE_MESSAGES[state];
}
