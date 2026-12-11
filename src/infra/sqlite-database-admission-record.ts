import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { setEnvironmentData, threadId } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { SqliteCleanCloseSealRefusal } from "./sqlite-clean-close-seal.js";
import {
  changedAdmissionEntries,
  changedAdmissionWriteScopes as changedWriteScopes,
} from "./sqlite-database-admission-delta.js";
import { SQLITE_DATABASE_ADMISSIONS_KEY } from "./sqlite-database-admission-key.js";
import {
  advanceSqliteDatabaseGeneration,
  readSqliteDatabaseGeneration,
  SqliteDatabaseGenerationSlot,
  SQLITE_DATABASE_GENERATION_LENGTH,
} from "./sqlite-database-generation.js";
import {
  CLOSED_DESCRIPTOR,
  EMPTY_DESCRIPTOR,
  closeSqliteAdmissionDescriptors,
  createSqliteAdmissionDescriptors,
  readRacingDescriptor,
  type SqliteAdmissionDescriptors,
  readSqliteDatabaseAdmissionIdentity,
  readDatabaseIdentityBirthtime,
  normalizeDatabasePath,
  type DatabaseFileIdentity,
} from "./sqlite-worker-identity.js";

export {
  advanceSqliteDatabaseGeneration,
  readSqliteDatabaseGeneration,
  SqliteDatabaseGenerationSlot,
  readSqliteDatabaseAdmissionIdentity,
};

const decodedValue = Symbol.for("openclaw.sqliteDatabaseAdmission.decodedValue");

export type AdmissionFactValue = {
  value: unknown;
  // Structured cloning drops symbol properties, so each receiver admits the wire value once.
  [decodedValue]?: { value: unknown };
};

export function readSqliteDatabaseAdmissionFact<T>(
  fact: AdmissionFactValue,
  key: SqliteDatabaseFactKey<T>,
): T | undefined {
  fact[decodedValue] ??= { value: key.read ? key.read(fact.value) : fact.value };
  // SAFETY: Each key names its typed publisher's value; boundary keys retain their decoder.
  return fact[decodedValue].value as T | undefined;
}

export function admitSqliteDatabaseFactValue<T>(
  key: SqliteDatabaseFactKey<T>,
  value: T,
): AdmissionFactValue {
  const fact: AdmissionFactValue = { value };
  readSqliteDatabaseAdmissionFact(fact, key);
  return fact;
}

export type AdmissionFact = AdmissionFactValue & {
  revision: number;
  schemaDependent: boolean;
  lifetime?: "process";
  publication: string;
  current: SharedArrayBuffer;
};
export type StagedAdmissionFact = AdmissionFactValue &
  Pick<AdmissionFact, "revision" | "schemaDependent"> & {
    ddlRevision: number;
  };
export type ScopedWriteRevision = {
  identity: string;
  // Revision, retirement, and active effect pins share custody across admission snapshots.
  state: Int32Array<SharedArrayBuffer>;
};

const MAX_WRITE_SCOPE_BYTES = 1024 * 1024;
const scopeRetention = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteDatabaseWriteScopeRetention"),
  () => new WeakMap<Map<string, ScopedWriteRevision>, { bytes: number; retired: Set<string> }>(),
);
// Account for UTF-16 keys plus the UUID, shared cell, and map/snapshot entries.
const writeScopeBytes = (key: string) => key.length * 2 + 256;

/** Idle receipts cache freshness; active effect guards retain their exact shared cells. */
export function retainSqliteDatabaseWriteScope(
  record: Admission,
  key: string,
  revision: ScopedWriteRevision,
): void {
  const scopes = record.writeScopes;
  let retention = scopeRetention.get(scopes);
  if (!retention) {
    retention = {
      bytes: [...scopes.keys()].reduce((bytes, scopeKey) => bytes + writeScopeBytes(scopeKey), 0),
      retired: new Set(),
    };
    scopeRetention.set(scopes, retention);
  }
  if (!scopes.delete(key)) {
    retention.bytes += writeScopeBytes(key);
  }
  scopes.set(key, revision);
  pruneSqliteDatabaseWriteScopes(record);
}

/** Active effect scopes may exceed the idle budget until their final release. */
export function pruneSqliteDatabaseWriteScopes(record: Admission): boolean {
  const retention = scopeRetention.get(record.writeScopes)!;
  if (retention.bytes <= MAX_WRITE_SCOPE_BYTES) {
    return false;
  }
  let changed = false;
  for (const [oldest, value] of record.writeScopes) {
    // Claim an unpinned cell before another isolate can retain it for an effect.
    const pins = Atomics.compareExchange(value.state, 2, 0, -1);
    if (pins > 0 && Atomics.load(value.state, 1) === 0) {
      continue;
    }
    Atomics.store(value.state, 1, 1);
    // A writer missing this cell must fence receipts registered after its dispatch.
    advanceSqliteDatabaseGeneration(record, "writeScopeRevision");
    record.writeScopes.delete(oldest);
    retention.bytes -= writeScopeBytes(oldest);
    retention.retired.add(oldest);
    changed = true;
    if (retention.bytes <= MAX_WRITE_SCOPE_BYTES) {
      break;
    }
  }
  return changed;
}

export type Admission = {
  descriptor: number;
  // Workers started after a package swap can inherit a single-descriptor host's records.
  racingDescriptor?: SqliteAdmissionDescriptors["racingDescriptor"];
  identity: string;
  physicalIdentity: DatabaseFileIdentity;
  location: string;
  descriptorOwner: number;
  generationId: string;
  generation: SharedArrayBuffer;
  /** Bounded, process-local diagnostics only; never consulted for admission. */
  writerDiagnostic: Int32Array<SharedArrayBuffer>;
  /** First-load diagnostic, shared with workers without rereading the seal. */
  cleanCloseRefusal?: SqliteCleanCloseSealRefusal;
  /** Last complete host snapshot; relays preserve this value without advancing it. */
  hostRevision?: number;
  writeScopes: Map<string, ScopedWriteRevision>;
  writeScopeRevision: number;
  /** Each worker shares its handle count and unsettled native-write count. */
  references: ReadonlyMap<number, SharedArrayBuffer>;
  facts: ReadonlyMap<string, AdmissionFact>;
};
type AdmissionSnapshot = Readonly<Omit<Admission, "writeScopes">> & {
  readonly writeScopes: readonly ReadonlyMap<string, ScopedWriteRevision>[];
};
export type SqliteDatabaseAdmissions = AdmissionSnapshot[];
type AdmissionPublications = Map<Admission, string[] | undefined>;
export type SqliteDatabaseAdmissionKey<T> = {
  name: string;
  read(this: void, value: unknown): T | undefined;
  schemaDependent?: boolean;
  /** Physical validation and owner-published decisions survive ordinary native close. */
  lifetime?: "process";
  /** Physical cache facts can be recaptured locally; their transport never gates a live connection. */
  writer?: "host" | "connection";
};
export type SqliteDatabaseAdmissionLocation = { identity: string; canonicalPath: string };
export type SqliteDatabaseAdmissionExchange = (
  admissions: SqliteDatabaseAdmissions,
  location?: string,
  create?: boolean,
  observedLocation?: SqliteDatabaseAdmissionLocation,
) => SqliteDatabaseAdmissions;

/** Internal typed publications need no decoder; public/custom keys retain their read contract. */
export type SqliteDatabaseFactKey<T> = Omit<SqliteDatabaseAdmissionKey<T>, "read"> & {
  read?: SqliteDatabaseAdmissionKey<T>["read"];
};

export function readSqliteDatabaseAdmissions(value: unknown): SqliteDatabaseAdmissions | undefined {
  // SAFETY: These facts come only from this process's paired worker and bootstrap transports.
  return Array.isArray(value) ? (value as SqliteDatabaseAdmissions) : undefined;
}

export function isSqliteDatabaseAdmissionRetired(
  record: Pick<Admission, "generation" | "racingDescriptor">,
  generation = new Int32Array(record.generation),
): boolean {
  return (
    Atomics.load(generation, SqliteDatabaseGenerationSlot.retired) !== 0 ||
    (record.racingDescriptor !== undefined &&
      Atomics.load(record.racingDescriptor, 0) < EMPTY_DESCRIPTOR)
  );
}

export function isSqliteDatabaseAdmissionFactCurrent(
  record: Pick<Admission, "generation" | "racingDescriptor">,
  fact: AdmissionFact,
): boolean {
  return (
    !isSqliteDatabaseAdmissionRetired(record) &&
    Atomics.load(new Int32Array(fact.current), 0) === 1 &&
    fact.revision === readSqliteDatabaseFactRevision(record, fact.schemaDependent)
  );
}

export function hasSqliteDatabaseSchemaAdmission(record: Admission | undefined): boolean {
  const fact = record?.facts.get("sqlite-schema");
  return Boolean(record && fact && isSqliteDatabaseAdmissionFactCurrent(record, fact));
}

export function readSqliteDatabaseFactRevision(
  record: Pick<Admission, "generation">,
  schemaDependent: boolean | undefined,
): number {
  return readSqliteDatabaseGeneration(record, schemaDependent ? "schemaRevision" : "factRevision");
}

export function publishSqliteDatabaseFact(
  record: Admission,
  key: Pick<
    SqliteDatabaseAdmissionKey<unknown>,
    "name" | "schemaDependent" | "lifetime" | "writer"
  >,
  value: AdmissionFactValue,
  revision: number,
  publication: string,
): boolean {
  if (
    isSqliteDatabaseAdmissionRetired(record) ||
    revision !== readSqliteDatabaseFactRevision(record, key.schemaDependent)
  ) {
    return false;
  }
  if (key.writer === "host") {
    // Missing-key consumers must stop reusing absence before the postimage replaces it.
    advanceSqliteDatabaseGeneration(record, "hostRevision");
  }
  const previous = record.facts.get(key.name);
  if (previous) {
    Atomics.store(new Int32Array(previous.current), 0, 0);
  }
  const current = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  Atomics.store(new Int32Array(current), 0, 1);
  record.facts = new Map(record.facts).set(key.name, {
    ...value,
    revision,
    schemaDependent: key.schemaDependent === true,
    lifetime: key.lifetime,
    publication,
    current,
  });
  advanceSqliteDatabaseGeneration(record, "publicationRevision");
  return true;
}

export function revokeSqliteDatabaseAdmissionFacts(record: Admission | undefined): void {
  if (!record) {
    return;
  }
  // Corruption can follow native close; shared cells also revoke retained physical facts.
  for (const fact of record.facts.values()) {
    Atomics.store(new Int32Array(fact.current), 0, 0);
  }
  advanceSqliteDatabaseGeneration(record, "schemaRevision");
  advanceSqliteDatabaseGeneration(record, "factRevision");
}

// Bucket snapshots bound copy-on-write work without retaining a history of revisions.
const EMPTY_WRITE_SCOPE_BUCKETS = Array.from(
  { length: 128 },
  () => new Map<string, ScopedWriteRevision>(),
);
type WriteScopeBuckets = typeof EMPTY_WRITE_SCOPE_BUCKETS;
type PublishedAdmission = {
  owner: Admission;
  writeScopes: WriteScopeBuckets;
  snapshot: AdmissionSnapshot;
};
const NO_SCOPE_KEYS: readonly string[] = [];

function snapshotWriteScopes(
  current: Admission["writeScopes"],
  previous: WriteScopeBuckets = EMPTY_WRITE_SCOPE_BUCKETS,
  keys?: readonly string[],
): WriteScopeBuckets {
  let buckets: WriteScopeBuckets = previous;
  const retention = scopeRetention.get(current);
  if (keys?.length === 0 && !retention?.retired.size) {
    return previous;
  }
  const visit = (value: ScopedWriteRevision | undefined, key: string) => {
    let hash = 0;
    for (let index = 0; index < key.length; index++) {
      hash = (hash * 31 + key.charCodeAt(index)) | 0;
    }
    const index = hash & (EMPTY_WRITE_SCOPE_BUCKETS.length - 1);
    const retired = !value || Atomics.load(value.state, 1) !== 0;
    if (retired) {
      if (current.delete(key) && retention) {
        retention.bytes -= writeScopeBytes(key);
      }
    }
    if (retired ? !previous[index]!.has(key) : previous[index]!.get(key) === value) {
      return;
    }
    if (buckets === previous) {
      buckets = previous.slice();
    }
    if (buckets[index] === previous[index]) {
      buckets[index] = new Map(previous[index]);
    }
    if (retired) {
      buckets[index]!.delete(key);
    } else {
      buckets[index]!.set(key, value!);
    }
  };
  if (keys) {
    for (const key of keys) {
      visit(current.get(key), key);
    }
  } else {
    current.forEach(visit);
  }
  for (const key of retention?.retired ?? []) {
    visit(current.get(key), key);
  }
  retention?.retired.clear();
  return buckets;
}

export type SqliteDatabaseAdmissionCursor = {
  revision: number;
  records: WeakMap<Admission, PublishedAdmission>;
};

export function createSqliteDatabaseAdmissionCursor(): SqliteDatabaseAdmissionCursor {
  return { revision: -1, records: new WeakMap() };
}

export type SqliteDatabaseDescriptorCustody = SqliteAdmissionDescriptors & {
  facts: Admission["facts"];
  file: BigIntStats;
  location: string;
};

export class SqliteDatabaseAdmissionRegistry {
  readonly records = new Map<string, Admission>();
  private exchangeCursor = createSqliteDatabaseAdmissionCursor();
  private readonly locations = new Map<string, string>();
  private readonly published = new Map<string, PublishedAdmission>();
  private readonly scopeSweeps = new WeakMap<Admission, number>();
  readonly descriptors = new Map<string, SqliteDatabaseDescriptorCustody>();
  private bootstrap: SqliteDatabaseAdmissions = [];
  private revision = 0;
  private retainProcessFacts = true;

  useConnectionScopedFacts(): void {
    this.retainProcessFacts = false;
  }

  changeReferences(record: Admission, change: 1 | -1): boolean {
    const previous = record.references.get(threadId);
    const references = previous ?? new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
    if (!previous) {
      record.references = new Map(record.references).set(threadId, references);
    }
    const count = Atomics.add(new Int32Array(references), 0, change) + change;
    if (count !== (change === 1 ? 1 : 0)) {
      return false;
    }
    if (change === -1) {
      this.retireUnreferenced(record);
    }
    if (
      !previous ||
      isSqliteDatabaseAdmissionRetired(record) ||
      this.scopeSweeps.get(record) !== readSqliteDatabaseGeneration(record, "writeScopeRevision")
    ) {
      this.publish(record);
    }
    return true;
  }

  private retireUnreferenced(record: Admission): void {
    if (threadId !== 0 || isSqliteDatabaseAdmissionRetired(record)) {
      return;
    }
    for (const references of record.references.values()) {
      if (Atomics.load(new Int32Array(references), 0) > 0) {
        return;
      }
    }
    const custody = this.descriptors.get(record.identity);
    const facts = new Map<string, AdmissionFact>();
    if (this.retainProcessFacts) {
      for (const [name, fact] of record.facts) {
        if (fact.lifetime === "process" && isSqliteDatabaseAdmissionFactCurrent(record, fact)) {
          facts.set(name, fact);
        }
      }
    }
    record.facts = facts;
    if (custody) {
      custody.facts = facts;
    }
    // Row facts and receipts retire; shared-owner physical facts can stay with descriptor custody.
    Atomics.compareExchange(
      new Int32Array(record.generation),
      SqliteDatabaseGenerationSlot.retired,
      0,
      2,
    );
    record.writeScopes.clear();
  }

  releaseWorker(owner: number): void {
    const changedRecords: AdmissionPublications = new Map();
    for (const record of this.records.values()) {
      const references = owner > 0 ? record.references.get(owner) : undefined;
      if (!references) {
        continue;
      }
      // A terminated worker cannot run the transaction's diagnostic finally.
      Atomics.compareExchange(record.writerDiagnostic, 1, owner + 1, 0);
      // Zero permits a live worker to reopen; negative cells cannot be revived by old snapshots.
      Atomics.store(new Int32Array(references), 0, -1);
      this.retireUnreferenced(record);
      changedRecords.set(record, undefined);
    }
    if (changedRecords.size > 0) {
      this.publish(changedRecords);
    }
  }

  observeLocation(location: string, identity: string | undefined): void {
    if (identity !== undefined && this.locations.get(location) === identity) {
      return;
    }
    const pathname = normalizeDatabasePath(path.resolve(location));
    if (identity === undefined) {
      this.locations.delete(pathname);
    } else {
      this.locations.set(pathname, identity);
    }
  }

  forLocation(location: string): Admission | undefined {
    return this.forIdentity(
      this.locations.get(location) ??
        this.locations.get(normalizeDatabasePath(path.resolve(location))),
    );
  }

  prepareLocation(location: string): () => Admission | undefined {
    const pathname = this.locations.has(location)
      ? location
      : normalizeDatabasePath(path.resolve(location));
    return () => this.forIdentity(this.locations.get(pathname));
  }

  forIdentity(identity: string | undefined): Admission | undefined {
    const record = identity === undefined ? undefined : this.records.get(identity);
    return record && !isSqliteDatabaseAdmissionRetired(record) ? record : undefined;
  }

  forget(identity: string): void {
    this.records.delete(identity);
    this.published.delete(identity);
    for (const [location, observed] of this.locations) {
      if (observed === identity) {
        this.locations.delete(location);
      }
    }
  }

  getDescriptorCustody(identity: string): SqliteDatabaseDescriptorCustody | undefined {
    const custody = this.descriptors.get(identity);
    if (custody && readRacingDescriptor(custody) === CLOSED_DESCRIPTOR) {
      this.descriptors.delete(identity);
      return undefined;
    }
    return custody;
  }

  /** Physical custody survives cancellation without publishing native authority. */
  retainDescriptorCustody(
    location: string,
    descriptor: number,
    opened: BigIntStats,
  ): SqliteDatabaseDescriptorCustody {
    const identity = readSqliteDatabaseAdmissionIdentity(opened);
    const existing = this.getDescriptorCustody(identity);
    if (existing) {
      if (existing.descriptor !== descriptor) {
        // Async preparation is serialized. Only the first synchronous lookup can race it.
        const slot = existing.racingDescriptor;
        const previous = Atomics.compareExchange(slot, 0, EMPTY_DESCRIPTOR, descriptor);
        if (previous !== EMPTY_DESCRIPTOR && previous !== descriptor) {
          throw new Error("SQLite cannot adopt another descriptor for this file");
        }
      }
      return existing;
    }
    const custody = {
      ...createSqliteAdmissionDescriptors(descriptor),
      location,
      file: opened,
      facts: new Map<string, AdmissionFact>(),
    };
    this.descriptors.set(identity, custody);
    return custody;
  }

  retainDescriptor(location: string, descriptor: number, opened: BigIntStats): Admission {
    const retained = this.retainDescriptorCustody(location, descriptor, opened);
    const identity = readSqliteDatabaseAdmissionIdentity(opened);
    const current = this.records.get(identity);
    this.observeLocation(location, identity);
    if (
      current &&
      current.racingDescriptor === retained.racingDescriptor &&
      !isSqliteDatabaseAdmissionRetired(current)
    ) {
      return current;
    }
    const record: Admission = {
      identity,
      physicalIdentity: {
        key: `file:${opened.dev}:${opened.ino}`,
        birthtime: readDatabaseIdentityBirthtime(opened),
      },
      location,
      descriptor: retained.descriptor,
      descriptorOwner: 0,
      racingDescriptor: retained.racingDescriptor,
      generationId: randomUUID(),
      generation: new SharedArrayBuffer(
        Int32Array.BYTES_PER_ELEMENT * SQLITE_DATABASE_GENERATION_LENGTH,
      ),
      writerDiagnostic: new Int32Array(new SharedArrayBuffer(125 * Int32Array.BYTES_PER_ELEMENT)),
      writeScopes: new Map(),
      writeScopeRevision: 0,
      references: new Map(),
      facts: new Map(
        [...retained.facts]
          .filter(([, fact]) => Atomics.load(new Int32Array(fact.current), 0) === 1)
          .map(([name, fact]) => [name, { ...fact, revision: 0 }]),
      ),
    };
    this.records.set(record.identity, record);
    // The first descriptor and custody object remain canonical across generations.
    retained.location = location;
    retained.facts = new Map();
    this.publish(record);
    return record;
  }

  /** Only the joined lifecycle owner may release a retained descriptor. */
  retireDescriptor(identity: string, options: { requireSoleDescriptor?: boolean }): boolean {
    const record = this.records.get(identity);
    const owner = this.descriptors.get(identity) ?? record;
    if (
      !owner?.racingDescriptor ||
      !closeSqliteAdmissionDescriptors(
        { descriptor: owner.descriptor, racingDescriptor: owner.racingDescriptor },
        identity,
        options,
      )
    ) {
      return false;
    }
    if (record) {
      Atomics.store(new Int32Array(record.generation), SqliteDatabaseGenerationSlot.retired, 1);
    }
    this.descriptors.delete(identity);
    this.forget(identity);
    this.publish();
    return true;
  }

  publish(
    selected?: Admission | AdmissionPublications,
    scopeKeys?: readonly string[],
    source?: "parent" | "bootstrap",
  ): void {
    const isBatch = selected instanceof Map;
    const scanAll = !selected || source === "bootstrap";
    if (scanAll) {
      for (const [identity, custody] of this.descriptors) {
        if (Atomics.load(custody.racingDescriptor, 0) === CLOSED_DESCRIPTOR) {
          this.descriptors.delete(identity);
        }
      }
    }
    let changed = false;
    const records =
      selected && source !== "bootstrap"
        ? isBatch
          ? selected.keys()
          : [selected]
        : this.records.values();
    for (const current of records) {
      if (!scanAll && this.records.get(current.identity) !== current) {
        continue;
      }
      const generation = new Int32Array(current.generation);
      if (isSqliteDatabaseAdmissionRetired(current, generation)) {
        this.forget(current.identity);
        continue;
      }
      if (scanAll && isBatch && !selected.has(current)) {
        continue;
      }
      let liveReferences: Map<number, SharedArrayBuffer> | undefined;
      for (const [owner, references] of current.references) {
        if (Atomics.load(new Int32Array(references), 0) < 0) {
          (liveReferences ??= new Map(current.references)).delete(owner);
        }
      }
      current.references = liveReferences ?? current.references;
      const published = this.published.get(current.identity);
      const previous = published?.owner === current ? published : undefined;
      const scopeRevision = Atomics.load(
        generation,
        SqliteDatabaseGenerationSlot.writeScopeRevision,
      );
      const keys = previous && selected ? (isBatch ? selected.get(current) : scopeKeys) : undefined;
      const sweep = keys === undefined && this.scopeSweeps.get(current) !== scopeRevision;
      const writeScopes = snapshotWriteScopes(
        current.writeScopes,
        previous?.writeScopes,
        keys ?? (sweep ? undefined : NO_SCOPE_KEYS),
      );
      // Keyed publications can acknowledge a revision without sweeping remote retirements.
      if (sweep) {
        this.scopeSweeps.set(current, scopeRevision);
      }
      if (threadId === 0) {
        current.writeScopeRevision = Atomics.load(
          generation,
          SqliteDatabaseGenerationSlot.writeScopeRevision,
        );
      }
      const hostRevision =
        threadId === 0
          ? Atomics.load(generation, SqliteDatabaseGenerationSlot.hostRevision)
          : current.hostRevision;
      const prior = previous?.snapshot;
      if (
        prior &&
        prior.facts === current.facts &&
        prior.references === current.references &&
        prior.hostRevision === hostRevision &&
        prior.writeScopeRevision === current.writeScopeRevision &&
        prior.cleanCloseRefusal === current.cleanCloseRefusal &&
        previous?.writeScopes === writeScopes
      ) {
        continue;
      }
      const snapshot: AdmissionSnapshot = {
        ...current,
        hostRevision,
        writeScopes:
          previous && writeScopes === previous.writeScopes
            ? previous.snapshot.writeScopes
            : writeScopes.filter((bucket) => bucket.size > 0),
      };
      const publication = { owner: current, writeScopes, snapshot };
      this.published.set(current.identity, publication);
      if (
        source === "parent" &&
        (!previous || this.exchangeCursor.records.get(current) === previous)
      ) {
        this.exchangeCursor.records.set(current, publication);
      }
      changed = true;
    }
    if (changed || this.bootstrap.length !== this.published.size) {
      this.revision++;
      this.bootstrap = Array.from(this.published.values(), (record) => record.snapshot);
      setEnvironmentData(SQLITE_DATABASE_ADMISSIONS_KEY, this.bootstrap);
    }
  }

  capture(
    cursor?: SqliteDatabaseAdmissionCursor,
    scope?: { location?: string; admissions?: readonly Pick<Admission, "identity">[] },
    notifyReferences?: Admission,
  ): SqliteDatabaseAdmissions {
    const identities = scope
      ? new Set([
          ...(scope.admissions?.map((record) => record.identity) ?? []),
          ...(scope.location === undefined
            ? []
            : [this.forLocation(scope.location)?.identity].filter((value) => value !== undefined)),
        ])
      : undefined;
    if (!identities && !cursor) {
      this.publish();
    }
    if (!identities && cursor?.revision === this.revision) {
      return [];
    }
    const records = identities
      ? [...identities].flatMap((identity) => {
          const record = this.published.get(identity);
          return record && !isSqliteDatabaseAdmissionRetired(record.snapshot) ? [record] : [];
        })
      : [...this.published.values()];
    if (!cursor) {
      return records.map((record) => record.snapshot);
    }
    // A scoped reply cannot acknowledge snapshots belonging to other databases.
    if (!identities) {
      cursor.revision = this.revision;
    }
    return records.flatMap((record) => {
      const { owner, snapshot } = record;
      const previous = cursor.records.get(owner);
      if (previous === record && notifyReferences !== owner) {
        return [];
      }
      cursor.records.set(owner, record);
      // One cursor follows one ordered receiver. Shared cells already carry revocation;
      // resend only replaced entries, not every session's buffer after each publication.
      return [
        previous
          ? {
              ...snapshot,
              facts: changedAdmissionEntries(snapshot.facts, previous.snapshot.facts),
              writeScopes: [changedWriteScopes(record.writeScopes, previous.writeScopes)],
              references: changedAdmissionEntries(
                snapshot.references,
                previous.snapshot.references,
              ),
            }
          : snapshot,
      ];
    });
  }

  captureExchange(
    scope?: { location?: string; admissions?: readonly Pick<Admission, "identity">[] },
    target?: string | Admission,
    notifyReferences?: boolean,
  ) {
    return target && typeof target !== "string" && isSqliteDatabaseAdmissionRetired(target)
      ? [{ ...target, facts: new Map(), writeScopes: [], references: new Map() }]
      : this.capture(
          this.exchangeCursor,
          scope,
          notifyReferences && typeof target === "object" ? target : undefined,
        );
  }

  resetExchangeCursor(): void {
    this.exchangeCursor = createSqliteDatabaseAdmissionCursor();
  }

  install(admissions: SqliteDatabaseAdmissions, source?: "parent" | "bootstrap"): boolean {
    let changedRecords: AdmissionPublications | undefined;
    for (const incoming of admissions) {
      let record = this.records.get(incoming.identity);
      if (incoming.descriptorOwner !== 0 || isSqliteDatabaseAdmissionRetired(incoming)) {
        const custody = this.descriptors.get(incoming.identity);
        if (custody && Atomics.load(custody.racingDescriptor, 0) === CLOSED_DESCRIPTOR) {
          this.descriptors.delete(incoming.identity);
        }
        if (record && isSqliteDatabaseAdmissionRetired(record)) {
          (changedRecords ??= new Map()).set(record, undefined);
        }
        continue;
      }
      let changed = false;
      if (record && isSqliteDatabaseAdmissionRetired(record)) {
        record = undefined;
      }
      if (!record) {
        record = {
          ...incoming,
          writeScopes: new Map(),
          hostRevision: undefined,
        };
        this.records.set(incoming.identity, record);
        this.observeLocation(incoming.location, incoming.identity);
        changed = true;
      } else if (record.generationId !== incoming.generationId) {
        // Only the host creates a generation; unrelated revocation cells cannot certify its facts.
        continue;
      }
      if (!record.cleanCloseRefusal && incoming.cleanCloseRefusal) {
        record.cleanCloseRefusal = incoming.cleanCloseRefusal;
        changed = true;
      }
      let facts: Map<string, AdmissionFact> | undefined;
      for (const [key, fact] of incoming.facts) {
        if (
          record.facts.get(key)?.publication !== fact.publication &&
          isSqliteDatabaseAdmissionFactCurrent(incoming, fact)
        ) {
          (facts ??= new Map(record.facts)).set(key, fact);
        }
      }
      record.facts = facts ?? record.facts;
      let scopeKeys = changedRecords?.get(record);
      for (const bucket of incoming.writeScopes) {
        for (const [key, revision] of bucket) {
          if (Atomics.load(revision.state, 1) !== 0) {
            continue;
          }
          // The host selects one shared incarnation for concurrent discoveries of the same key.
          const previous = record.writeScopes.get(key);
          if (
            previous?.identity === revision.identity ||
            (threadId === 0 && previous && Atomics.load(previous.state, 1) === 0)
          ) {
            continue;
          }
          if (threadId === 0) {
            const previousRevision = advanceSqliteDatabaseGeneration(record, "writeScopeRevision");
            // The keyed publication covers this addition, never an unseen peer's retirement.
            if (this.scopeSweeps.get(record) === previousRevision) {
              this.scopeSweeps.set(record, (previousRevision + 1) | 0);
            }
          }
          retainSqliteDatabaseWriteScope(record, key, revision);
          (scopeKeys ??= []).push(key);
        }
      }
      const writeScopeRevision = readSqliteDatabaseGeneration(record, "writeScopeRevision");
      if (threadId === 0 || incoming.writeScopeRevision === writeScopeRevision) {
        changed ||= record.writeScopeRevision !== writeScopeRevision;
        record.writeScopeRevision = writeScopeRevision;
      }
      let liveReferences: Map<number, SharedArrayBuffer> | undefined;
      for (const [owner, references] of incoming.references) {
        if (!record.references.has(owner) && Atomics.load(new Int32Array(references), 0) >= 0) {
          (liveReferences ??= new Map(record.references)).set(owner, references);
        }
      }
      record.references = liveReferences ?? record.references;
      if (
        threadId !== 0 &&
        incoming.hostRevision !== undefined &&
        incoming.hostRevision !== record.hostRevision &&
        incoming.hostRevision === readSqliteDatabaseGeneration(record, "hostRevision")
      ) {
        record.hostRevision = incoming.hostRevision;
        changed = true;
      }
      // Only the host has every borrower's reference cell; worker snapshots can omit later peers.
      this.retireUnreferenced(record);
      if (
        changed ||
        facts ||
        liveReferences ||
        scopeKeys ||
        isSqliteDatabaseAdmissionRetired(record)
      ) {
        // Reuse the admitted snapshot; only imported cells need keyed publication.
        (changedRecords ??= new Map()).set(record, scopeKeys);
      }
    }
    if (changedRecords || source === "bootstrap") {
      this.publish(changedRecords, undefined, source);
    }
    return changedRecords !== undefined;
  }
}
