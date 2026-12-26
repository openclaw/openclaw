import { AsyncLocalStorage } from "node:async_hooks";
import { toUSVString } from "node:util";
import { serialize } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Selectable } from "kysely";
import type { EngineConnection } from "../infra/sql-connection.js";
import { sqlPublicationAnchor } from "../infra/sql-connection.js";
import type { SqliteCommitReceipt, SqliteCommittedFact } from "../infra/sqlite-commit-receipt.js";
import { SQLITE_WORKER_MAX_MESSAGE_BYTES } from "../infra/sqlite-worker-contract.js";
import {
  deferSqliteWorkerCommitReceipt,
  observeSqliteWorkerCommittedFacts,
  type SqliteWorkerAdmissionFactory,
} from "../infra/sqlite-worker-operation-admission.js";
import { observeSqliteWorkerAdmissionFinish } from "../infra/sqlite-worker-operation-settlement.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import {
  createKeyedStateDomainPublication,
  type StateDomainChange,
} from "../state/state-domain-publication.js";

type PluginStateRow = Selectable<DB["plugin_state_entries"]>;
type EntryKey = Pick<PluginStateRow, "plugin_id" | "namespace" | "entry_key">;
type Receipt = SqliteCommitReceipt<PluginStateRow>;
type PluginStateChange = StateDomainChange<PluginStateRow>;
type SubmittedFact = { kind: "submitted"; value: Omit<PluginStateRow, "value_json"> };

function resolveSubmittedReceipt(
  receipt: unknown,
  submitted: ReadonlyMap<string, string> | undefined,
): unknown {
  if (!isRecord(receipt) || !(receipt.facts instanceof Map)) {
    return receipt;
  }
  const facts: ReadonlyMap<unknown, unknown> = receipt.facts;
  let resolved: Map<unknown, unknown> | undefined;
  for (const [key, fact] of facts) {
    if (!isRecord(fact) || fact.kind !== "submitted") {
      continue;
    }
    const valueJson = typeof key === "string" ? submitted?.get(key) : undefined;
    if (valueJson === undefined || !isRecord(fact.value)) {
      return undefined;
    }
    resolved ??= new Map(facts);
    resolved.set(key, { kind: "postimage", value: { ...fact.value, value_json: valueJson } });
  }
  return resolved ? { ...receipt, facts: resolved } : receipt;
}

export type PluginStatePublicationScope = {
  pluginId: string;
  namespace: string;
  key?: string;
};
export type PluginStatePublicationEffect =
  | { readonly kind: "unchanged" }
  | { readonly kind: "postimage"; readonly valueJson: string };
type PendingPublication = {
  scopes?: readonly PluginStatePublicationScope[];
  effect?: PluginStatePublicationEffect;
};

export type PluginStateReadDependency = {
  identity?: string | symbol;
  pluginId: string;
  namespace: string;
  keys: readonly string[];
};

type ReadSource = Pick<OpenClawStateWorkerContext["admission"], "isCurrent" | "assertCurrent">;
type PluginStateReadCapture = {
  dependencies?: PluginStateReadDependency[];
  sources?: ReadSource[];
  accepting: boolean;
  current: boolean;
  keyCount: number;
};

const emptyDependencies: readonly PluginStateReadDependency[] = Object.freeze([]);
const activeReadCaptures = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginStateActiveReadCaptures"),
  () => new Set<PluginStateReadCapture>(),
);

const state = resolveGlobalSingleton(Symbol.for("openclaw.pluginStatePublication"), () => ({
  reads: new AsyncLocalStorage<PluginStateReadCapture>(),
  pending: new Map<string | symbol, Set<PendingPublication>>(),
  unavailable: new Set<string | symbol>(),
}));

const publication = createKeyedStateDomainPublication<PluginStateRow>({
  domain: "plugin-state",
  isFact: (key, fact) =>
    fact.kind === "absent" ||
    (fact.kind === "postimage" &&
      isRow(fact.value) &&
      pluginStatePublicationKey(fact.value) === key),
  invalidReceiptMessage: "Plugin state commit receipt is invalid",
  installFailureMessage: "Plugin state fact installation failed",
  mutationDuringInstallMessage: "Plugin state cannot mutate during fact installation",
  closedMessage: "Plugin state publication is closed",
  changedOwnerMessage: "Plugin state receipt changed owner",
});

export function pluginStatePublicationKey(row: EntryKey): string {
  return JSON.stringify([row.plugin_id, row.namespace, toUSVString(row.entry_key)]);
}

const reconciliation = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginStatePublicationReconciliation"),
  () => ({
    epochs: new Map<string | symbol, number>(),
    active: new Map<string | symbol, Promise<boolean>>(),
  }),
);

publication.subscribeFacts((change) => {
  if (change.kind === "unknown") {
    state.unavailable.add(change.identity);
    reconciliation.epochs.set(
      change.identity,
      (reconciliation.epochs.get(change.identity) ?? 0) + 1,
    );
  }
  if (change.kind === "committed" || change.kind === "unknown") {
    for (const capture of activeReadCaptures) {
      if (
        capture.dependencies &&
        pluginStateReadDependenciesAffected(capture.dependencies, change)
      ) {
        capture.current = false;
        activeReadCaptures.delete(capture);
      }
    }
  }
});

export function isPluginStatePublicationUnavailable(identity: string | symbol): boolean {
  return state.unavailable.has(identity);
}

export function reconcilePluginStatePublication(
  identity: string | symbol,
  confirmCommitted: () => Promise<void>,
): Promise<boolean> {
  if (!state.unavailable.has(identity)) {
    return Promise.resolve(true);
  }
  const active = reconciliation.active.get(identity);
  if (active) {
    return active;
  }
  const epoch = reconciliation.epochs.get(identity);
  const run = (async () => {
    try {
      await confirmCommitted();
    } catch {
      return false;
    }
    if (!state.unavailable.has(identity)) {
      return true;
    }
    if (reconciliation.epochs.get(identity) !== epoch) {
      return false;
    }
    state.unavailable.delete(identity);
    reconciliation.epochs.delete(identity);
    return true;
  })().finally(() => {
    if (reconciliation.active.get(identity) === run) {
      reconciliation.active.delete(identity);
    }
  });
  reconciliation.active.set(identity, run);
  return run;
}

export const pluginStatePublication = {
  stagePostimage: stagePluginStatePostimage,
  stageDeletions: stagePluginStateDeletions,
  subscribeFacts: publication.subscribeFacts,
};

type ReceiptNamespaceIndex = {
  readonly namespaces: ReadonlyMap<string, ReadonlySet<string>>;
  readonly hasUnparsedKey: boolean;
};

const dependencyPublicationKeysCache = new WeakMap<PluginStateReadDependency, readonly string[]>();
const receiptNamespacesCache = new WeakMap<Receipt, ReceiptNamespaceIndex>();

function addReceiptNamespace(
  namespaces: Map<string, Set<string>>,
  pluginId: string,
  namespace: string,
): void {
  let entries = namespaces.get(pluginId);
  if (!entries) {
    entries = new Set<string>();
    namespaces.set(pluginId, entries);
  }
  entries.add(namespace);
}

function getReceiptNamespaceIndex(receipt: Receipt): ReceiptNamespaceIndex {
  let cached = receiptNamespacesCache.get(receipt);
  if (!cached) {
    const namespaces = new Map<string, Set<string>>();
    let hasUnparsedKey = false;
    for (const [key, fact] of receipt.facts) {
      if (fact.kind === "postimage") {
        addReceiptNamespace(namespaces, fact.value.plugin_id, fact.value.namespace);
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(key);
        if (
          Array.isArray(parsed) &&
          parsed.length === 3 &&
          typeof parsed[0] === "string" &&
          typeof parsed[1] === "string" &&
          typeof parsed[2] === "string"
        ) {
          addReceiptNamespace(namespaces, parsed[0], parsed[1]);
        } else {
          hasUnparsedKey = true;
        }
      } catch {
        hasUnparsedKey = true;
      }
    }
    cached = { namespaces, hasUnparsedKey };
    receiptNamespacesCache.set(receipt, cached);
  }
  return cached;
}

function dependencyMatchesReceiptFacts(
  dependency: PluginStateReadDependency,
  facts: Receipt["facts"],
): boolean {
  if (Object.isFrozen(dependency) && Object.isFrozen(dependency.keys)) {
    let cached = dependencyPublicationKeysCache.get(dependency);
    if (!cached) {
      cached = dependency.keys.map((key) =>
        pluginStatePublicationKey({
          plugin_id: dependency.pluginId,
          namespace: dependency.namespace,
          entry_key: key,
        }),
      );
      dependencyPublicationKeysCache.set(dependency, cached);
    }
    for (const pubKey of cached) {
      if (facts.has(pubKey)) {
        return true;
      }
    }
    return false;
  }
  for (const key of dependency.keys) {
    if (
      facts.has(
        pluginStatePublicationKey({
          plugin_id: dependency.pluginId,
          namespace: dependency.namespace,
          entry_key: key,
        }),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function recordPluginStateReadDependency(
  dependency: PluginStateReadDependency,
  source?: ReadSource,
): void {
  const capture = state.reads.getStore();
  if (!capture) {
    return;
  }
  if (!capture.accepting) {
    throw new Error("Plugin state read capture has ended");
  }
  capture.keyCount += dependency.keys.length;
  if (capture.keyCount > 10_000) {
    throw new Error("Plugin state ownership reads exceeded 10,000 dependency keys");
  }
  const recorded: PluginStateReadDependency =
    Object.isFrozen(dependency) && Object.isFrozen(dependency.keys)
      ? dependency
      : Object.freeze({
          ...(dependency.identity !== undefined ? { identity: dependency.identity } : {}),
          pluginId: dependency.pluginId,
          namespace: dependency.namespace,
          keys: Object.freeze([...dependency.keys]),
        });
  if (capture.dependencies) {
    capture.dependencies.push(recorded);
  } else {
    capture.dependencies = [recorded];
    activeReadCaptures.add(capture);
  }
  if (source) {
    if (capture.sources) {
      capture.sources.push(source);
    } else {
      capture.sources = [source];
    }
  }
}

export function pluginStateReadDependenciesAffected(
  dependencies: readonly PluginStateReadDependency[],
  change: PluginStateChange,
): boolean {
  if (change.kind === "pending" || change.kind === "settled" || dependencies.length === 0) {
    return false;
  }
  if (change.kind === "committed") {
    if (change.receipt.facts.size === 0) {
      return false;
    }
    const identity = change.receipt.source.identity;
    const affected = getReceiptNamespaceIndex(change.receipt);
    for (const dependency of dependencies) {
      if (dependency.identity !== undefined && dependency.identity !== identity) {
        continue;
      }
      if (
        !affected.hasUnparsedKey &&
        !affected.namespaces.get(dependency.pluginId)?.has(dependency.namespace)
      ) {
        continue;
      }
      if (dependencyMatchesReceiptFacts(dependency, change.receipt.facts)) {
        return true;
      }
    }
    return false;
  }
  const identity = change.identity;
  for (const dependency of dependencies) {
    if (dependency.identity !== undefined && dependency.identity !== identity) {
      continue;
    }
    return true;
  }
  return false;
}

export async function capturePluginStateReadDependencies<T>(read: () => Promise<T>) {
  const capture: PluginStateReadCapture = {
    accepting: true,
    current: true,
    keyCount: 0,
  };
  const release = () => {
    capture.current = capture.accepting = false;
    activeReadCaptures.delete(capture);
  };
  try {
    const value = await state.reads.run(capture, read);
    capture.accepting = false;
    return {
      value,
      dependencies: capture.dependencies ? Object.freeze(capture.dependencies) : emptyDependencies,
      assertCurrent() {
        if (!capture.current) {
          throw new Error("Plugin state changed while preparing session ownership");
        }
        capture.sources?.forEach((source) => source.assertCurrent());
      },
      isCurrent() {
        return capture.current && (capture.sources?.every((source) => source.isCurrent()) ?? true);
      },
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

function stagePluginStatePostimage(db: EngineConnection, row: PluginStateRow): void {
  publication.stageFacts(
    db,
    new Map([[pluginStatePublicationKey(row), { kind: "postimage", value: { ...row } }]]),
  );
}

function stagePluginStateDeletions(db: EngineConnection, rows: readonly EntryKey[]): void {
  publication.stageDeletions(db, rows.map(pluginStatePublicationKey));
}

export type PluginStateCommitReceipt = Receipt;

export function compactPluginStateCommitReceipt(
  captured: PluginStateCommitReceipt,
  submitted: ReadonlyMap<string, string> | undefined,
) {
  const facts = submitted
    ? new Map<string, SqliteCommittedFact<PluginStateRow> | SubmittedFact>(
        [...captured.facts].map(([key, fact]) => {
          if (fact.kind === "postimage") {
            const { value_json, ...value } = fact.value;
            if (submitted.get(key) === value_json) {
              return [key, { kind: "submitted", value }];
            }
          }
          return [key, fact];
        }),
      )
    : captured.facts;
  return { ...captured, facts };
}

export function capturePluginStateReceipt<T>(db: EngineConnection, write: () => T) {
  return publication.capture(db, write);
}

export function withPluginStateWorkerReceipt<T>(
  db: EngineConnection,
  submitted: ReadonlyMap<string, string> | undefined,
  write: () => T,
  additionalFacts?: (result: T) => Record<string, unknown>,
): T {
  const { result, receipt: captured } = capturePluginStateReceipt(db, write);
  const metadata = additionalFacts?.(result);
  const receipt = { ...metadata, ...compactPluginStateCommitReceipt(captured, submitted) };
  deferSqliteWorkerCommitReceipt(
    sqlPublicationAnchor(db),
    serialize(receipt).byteLength <= SQLITE_WORKER_MAX_MESSAGE_BYTES
      ? receipt
      : { ...metadata, kind: "unknown", identity: receipt.source.identity },
    captured.facts.size === 0 ? "settlement" : "commit",
  );
  return result;
}

function isRow(value: unknown): value is PluginStateRow {
  return (
    isRecord(value) &&
    typeof value.plugin_id === "string" &&
    typeof value.namespace === "string" &&
    typeof value.entry_key === "string" &&
    typeof value.value_json === "string" &&
    (typeof value.created_at === "number" || typeof value.created_at === "bigint") &&
    (value.expires_at === null ||
      typeof value.expires_at === "number" ||
      typeof value.expires_at === "bigint")
  );
}

export function assertPluginStatePublicationSettled(
  identity: string,
  scope?: PluginStatePublicationScope,
): void {
  if (state.unavailable.has(identity)) {
    throw new Error("Plugin state authority is unavailable");
  }
  if (hasPendingPluginStatePublication(identity, scope)) {
    throw new Error("Plugin state authority is unavailable");
  }
}

export function hasPendingPluginStatePublication(
  identity: string,
  scope?: PluginStatePublicationScope,
): boolean {
  for (const pending of state.pending.get(identity) ?? []) {
    if (pendingPublicationOverlaps(scope, pending)) {
      return true;
    }
  }
  return false;
}

function pendingPublicationOverlaps(
  scope: PluginStatePublicationScope | undefined,
  pending: PendingPublication,
): boolean {
  return (
    pending.scopes === undefined ||
    pending.scopes.some((write) => publicationScopesOverlap(scope, write))
  );
}

function publicationScopesOverlap(
  scope: PluginStatePublicationScope | undefined,
  write: PluginStatePublicationScope | undefined,
): boolean {
  return (
    !scope ||
    !write ||
    (scope.pluginId === write.pluginId &&
      scope.namespace === write.namespace &&
      (scope.key === undefined ||
        write.key === undefined ||
        toUSVString(scope.key) === toUSVString(write.key)))
  );
}

export function assertPluginStatePublicationPreserves(
  identity: string,
  scope: PluginStatePublicationScope,
  assertValueCurrent: (value: unknown) => void,
): void {
  if (state.unavailable.has(identity)) {
    throw new Error("Plugin state authority is unavailable");
  }
  for (const pending of state.pending.get(identity) ?? []) {
    if (!pendingPublicationOverlaps(scope, pending)) {
      continue;
    }
    if (!pending.effect) {
      throw new Error("Plugin state authority is unavailable");
    }
    if (pending.effect.kind === "postimage") {
      assertValueCurrent(JSON.parse(pending.effect.valueJson));
    }
  }
}

export function beginPluginStatePublication(
  identity: () => string | symbol,
  assertCurrent?: () => void,
  scope?: PluginStatePublicationScope | readonly PluginStatePublicationScope[],
  effect?: PluginStatePublicationEffect,
) {
  const pendingIdentity = identity();
  const hold: PendingPublication = {
    scopes: scope === undefined || Array.isArray(scope) ? scope : [scope],
    effect,
  };
  const holds = state.pending.get(pendingIdentity) ?? new Set<PendingPublication>();
  holds.add(hold);
  state.pending.set(pendingIdentity, holds);
  const release = () => {
    if (holds.delete(hold) && holds.size === 0) {
      state.pending.delete(pendingIdentity);
    }
  };
  let pending: ReturnType<typeof publication.begin>;
  try {
    pending = publication.begin({
      identity: pendingIdentity,
      assertCurrent() {
        assertCurrent?.();
        if (identity() !== pendingIdentity) {
          throw new Error("Plugin state receipt changed owner");
        }
      },
    });
  } catch (error) {
    release();
    throw error;
  }
  return {
    install: pending.committed,
    isOnlyPending() {
      return holds.size === 1 && holds.has(hold) && identity() === pendingIdentity;
    },
    finish(outcome: "completed" | "unknown") {
      release();
      pending.finish(outcome === "completed", true);
    },
  };
}

export function withPluginStatePublication(
  createAdmission: SqliteWorkerAdmissionFactory,
  context: OpenClawStateWorkerContext,
  values: ReadonlyMap<string, string> | undefined,
  onCommitted?: (facts: unknown) => void,
  scope?: PluginStatePublicationScope | readonly PluginStatePublicationScope[],
  effect?: PluginStatePublicationEffect,
  selectReceipt: (facts: unknown) => unknown = (facts) => facts,
): SqliteWorkerAdmissionFactory {
  let submitted = values;
  return (operation) => {
    const pending = beginPluginStatePublication(
      () => context.admission.identity.key,
      context.assertPublicationCurrent ?? context.admission.assertCurrent,
      scope,
      effect,
    );
    let owner: ReturnType<SqliteWorkerAdmissionFactory>;
    try {
      owner = createAdmission(operation);
    } catch (error) {
      try {
        pending.finish("completed");
      } catch {}
      throw error;
    }
    let installed = false;
    observeSqliteWorkerAdmissionFinish(owner.admission, () => {
      submitted = undefined;
      const settlement = owner.admission.settlement;
      pending.finish(
        settlement?.kind === "completed" && (!settlement.committed || installed)
          ? "completed"
          : "unknown",
      );
    });
    observeSqliteWorkerCommittedFacts(owner.admission, ({ facts }) => {
      const resolved = resolveSubmittedReceipt(selectReceipt(facts), submitted);
      if (resolved === undefined) {
        pending.finish("unknown");
        return;
      }
      pending.install(resolved);
      installed = true;
      onCommitted?.(resolved);
    });
    return owner;
  };
}
