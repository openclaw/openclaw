import { AsyncLocalStorage } from "node:async_hooks";
import fs, { type BigIntStats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { threadId } from "node:worker_threads";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { hasErrnoCode } from "./errno.js";
import { runWithMainThreadTask } from "./main-thread-stall.js";
import {
  exchangeSqliteDatabaseAdmission as exchange,
  sqliteDatabaseAdmissionState as state,
} from "./sqlite-database-admission-context.js";
import {
  readSqliteDatabaseAdmissionIdentity as identity,
  isSqliteDatabaseAdmissionRetired as isRetired,
  type Admission,
  type SqliteDatabaseAdmissionLocation,
  type SqliteDatabaseDescriptorCustody,
} from "./sqlite-database-admission-record.js";
import { createSqliteLifecycleAggregateError } from "./sqlite-lifecycle-errors.js";
import {
  assertDatabaseFileIdentity,
  inspectDatabasePathIdentity,
  readDatabaseIdentityBirthtime,
  type DatabaseFileIdentity,
  type DatabasePathIdentity,
} from "./sqlite-worker-identity.js";

export function resolveSqliteDatabaseFilePath(location: string): string {
  if (!location.startsWith("file:")) {
    return location;
  }
  const [uriFilename = ""] = location.slice("file:".length).split(/[?#]/u, 1);
  return uriFilename.startsWith("/") ? fileURLToPath(location) : decodeURIComponent(uriFilename);
}

function fileIdentity(file: BigIntStats, canonicalPath: string): DatabasePathIdentity {
  return {
    key: `file:${file.dev}:${file.ino}`,
    canonicalPath,
    birthtime: readDatabaseIdentityBirthtime(file),
  };
}

const sqliteCreatedFiles = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteCreatedFiles"),
  () => new AsyncLocalStorage<Map<string, string>>(),
);

export function withCreatedSqliteFiles<T>(
  run: (created: ReadonlyMap<string, string>) => Promise<T>,
): Promise<T> {
  const created = new Map<string, string>();
  return sqliteCreatedFiles.run(created, () => run(created));
}

export function wasSqliteFileCreatedInCurrentScope(database: DatabaseSync): boolean {
  const created = sqliteCreatedFiles.getStore();
  const record = created && state.connections.get(database);
  return record !== undefined && created?.get(record.location) === record.identity;
}

const preparedDescriptors = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteDatabasePreparedDescriptors"),
  () => new WeakSet<Admission | SqliteDatabaseDescriptorCustody>(),
);

export function createSqliteDatabaseDescriptorOwner() {
  function markPrepared(record: Admission): void {
    preparedDescriptors.add(state.registry.getDescriptorCustody(record.identity) ?? record);
  }

  function loadPrepared(record: Admission): void {
    if (threadId !== 0) {
      return;
    }
    const custody = state.registry.getDescriptorCustody(record.identity) ?? record;
    if (preparedDescriptors.has(custody)) {
      return;
    }
    preparedDescriptors.add(custody);
    state.registry.publish(record);
  }

  function prepareOwnedSqliteDatabaseAdmission(params: {
    location: string;
    expectedIdentity: DatabaseFileIdentity;
    assertCurrent: () => void;
  }): Promise<void> {
    const { expectedIdentity, ...request } = params;
    return prepareDescriptor(request, expectedIdentity).then(() => {});
  }

  type Preparation = {
    location: string;
    assertCurrent: () => void;
    identity?: DatabasePathIdentity;
    expectedIdentity?: DatabaseFileIdentity;
    observedLocation?: SqliteDatabaseAdmissionLocation;
    retainAcquisition?(completion: Promise<void>): void;
    create?: {
      authorize(canonicalPath: string): void | Promise<void>;
      created?(identity: DatabasePathIdentity): void;
    };
  };

  function prepareDescriptor(
    params: Preparation,
    privateStaging?: DatabaseFileIdentity,
  ): Promise<DatabasePathIdentity | undefined> {
    const target = privateStaging
      ? { filename: params.location, create: false }
      : resolveAdmissionTarget(params.location, params.create !== undefined);
    if (!target) {
      return Promise.resolve(undefined);
    }
    const { filename, create } = target;
    let suppliedIdentity = params.identity;
    const prepare = async (): Promise<DatabasePathIdentity | undefined> => {
      if (privateStaging && threadId !== 0) {
        throw new Error("SQLite descriptor preparation belongs to the host");
      }
      params.assertCurrent();
      let observed: DatabasePathIdentity | undefined;
      if (privateStaging) {
        const file = await fs.promises.stat(filename, { bigint: true });
        assertDatabaseFileIdentity(file, privateStaging);
        const canonical = await fs.promises.realpath(filename);
        params.assertCurrent();
        if (canonical !== filename) {
          throw new Error("SQLite private staging location changed before admission");
        }
        observed = fileIdentity(file, canonical);
      } else {
        observed = suppliedIdentity ?? (await inspectDatabasePathIdentity(filename));
        suppliedIdentity = undefined;
        params.assertCurrent();
      }
      if (!observed) {
        return undefined;
      }
      if (
        params.expectedIdentity &&
        (observed.key !== params.expectedIdentity.key ||
          (params.expectedIdentity.birthtime !== undefined &&
            observed.birthtime !== params.expectedIdentity.birthtime))
      ) {
        throw new Error("SQLite Worker path no longer matches its borrowed native owner");
      }
      const exists = observed.key.startsWith("file:");
      const creator = !exists && create ? params.create : undefined;
      if (!exists && !creator) {
        return observed;
      }
      const key = `${observed.key.slice("file:".length)}:${observed.birthtime}`;
      if (params.observedLocation && params.observedLocation.identity !== key) {
        throw new Error("SQLite database changed while retaining its admission identity");
      }
      if (threadId !== 0) {
        if (creator) {
          throw new Error("SQLite descriptor creation belongs to the host");
        }
        pathAdmission(filename, key);
        params.assertCurrent();
        return observed;
      }
      if (params.observedLocation?.retire) {
        state.registry.retireDescriptor(key, params.observedLocation);
        return observed;
      }
      const custody = exists ? state.registry.getDescriptorCustody(key) : undefined;
      if (custody) {
        assertDatabaseFileIdentity(custody.file, observed);
        if (
          retainPreparedSqliteDatabaseAdmissionLocation(filename, undefined, {
            identity: key,
            canonicalPath: observed.canonicalPath,
          })
        ) {
          return observed;
        }
      }
      if (creator) {
        await creator.authorize(observed.canonicalPath);
      }
      if (!custody && !privateStaging) {
        params.assertCurrent();
      }
      const accepted =
        !custody && !privateStaging && params.retainAcquisition ? createDeferredCore() : undefined;
      if (accepted) {
        params.retainAcquisition?.(accepted.promise);
      }
      let acquired: number | undefined;
      let retained = false;
      let rollbackDescriptor: number | undefined;
      try {
        const descriptor =
          custody?.descriptor ??
          (acquired = await new Promise<number>((resolve, reject) => {
            fs.open(filename, creator ? "wx+" : "r", 0o644, (error, value) =>
              error ? reject(error) : resolve(value),
            );
          }));
        const opened =
          custody && !privateStaging
            ? custody.file
            : await new Promise<BigIntStats>((resolve, reject) => {
                fs.fstat(descriptor, { bigint: true }, (error, value) =>
                  error ? reject(error) : resolve(value),
                );
              });
        if (exists) {
          assertDatabaseFileIdentity(opened, observed);
        }
        let owner = custody;
        if (privateStaging) {
          rollbackDescriptor = acquired;
        } else if (!custody) {
          owner = state.registry.retainDescriptorCustody(
            observed.canonicalPath,
            descriptor,
            opened,
          );
          retained = true;
        }
        const physical = exists ? observed : fileIdentity(opened, observed.canonicalPath);
        if (privateStaging) {
          assertDatabaseFileIdentity(
            await fs.promises.stat(filename, { bigint: true }),
            privateStaging,
          );
        } else {
          const currentPath = await inspectDatabasePathIdentity(filename);
          if (
            !currentPath ||
            currentPath.key !== physical.key ||
            currentPath.birthtime !== physical.birthtime ||
            currentPath.canonicalPath !== physical.canonicalPath
          ) {
            throw new Error("SQLite database changed identity during admission");
          }
        }
        params.assertCurrent();
        if (owner && state.registry.getDescriptorCustody(identity(opened)) !== owner) {
          creator?.created?.(physical);
          return prepare();
        }
        const record = state.registry.retainDescriptor(physical.canonicalPath, descriptor, opened);
        rollbackDescriptor = undefined;
        state.registry.observeLocation(filename, record.identity);
        if (exists) {
          loadPrepared(record);
        } else {
          markPrepared(record);
          sqliteCreatedFiles.getStore()?.set(physical.canonicalPath, record.identity);
          creator?.created?.(physical);
        }
        return physical;
      } catch (error) {
        if (acquired === undefined && creator && hasErrnoCode(error, "EEXIST")) {
          return prepare();
        }
        if (acquired !== undefined && !retained) {
          accepted?.reject(error);
        }
        if (rollbackDescriptor !== undefined) {
          const descriptor = rollbackDescriptor;
          try {
            await new Promise<void>((resolve, reject) => {
              fs.close(descriptor, (closeError) => (closeError ? reject(closeError) : resolve()));
            });
          } catch (cleanupError) {
            throw createSqliteLifecycleAggregateError(
              [error, cleanupError],
              "SQLite preparation cleanup failed",
              error,
            );
          }
        }
        throw error;
      } finally {
        accepted?.resolve();
      }
    };
    const prepared = state.descriptorPreparation.then(prepare);
    state.descriptorPreparation = prepared.then(
      () => {},
      () => {},
    );
    return prepared;
  }

  function retainPreparedSqliteDatabaseAdmissionLocation(
    location: string,
    expectedIdentity?: DatabaseFileIdentity | "recorded",
    observedLocation?: SqliteDatabaseAdmissionLocation,
  ): boolean {
    const bound = observedLocation
      ? state.registry.forIdentity(observedLocation.identity)
      : expectedIdentity !== undefined
        ? state.registry.forLocation(location)
        : undefined;
    const expected = expectedIdentity === "recorded" ? bound?.physicalIdentity : expectedIdentity;
    const custodyIdentity = observedLocation?.identity ?? bound?.identity;
    const custody = custodyIdentity && state.registry.getDescriptorCustody(custodyIdentity);
    if (!custody || !preparedDescriptors.has(custody)) {
      return false;
    }
    if (observedLocation) {
      if (expected) {
        assertDatabaseFileIdentity(custody.file, expected);
      }
      if (observedLocation.retire) {
        state.registry.retireDescriptor(observedLocation.identity, observedLocation);
        return true;
      }
      const canonicalPath = observedLocation.canonicalPath;
      const retained =
        bound?.racingDescriptor === custody.racingDescriptor
          ? bound
          : state.registry.retainDescriptor(canonicalPath, custody.descriptor, custody.file);
      state.registry.observeLocation(canonicalPath, retained.identity);
      state.registry.observeLocation(location, retained.identity);
      markPrepared(retained);
      return true;
    }
    if (
      bound &&
      expected?.birthtime !== undefined &&
      bound.physicalIdentity.key === expected.key &&
      bound.physicalIdentity.birthtime === expected.birthtime &&
      custody.descriptor === bound.descriptor
    ) {
      markPrepared(bound);
      return true;
    }
    return false;
  }

  function pathAdmission(location: string, observedIdentity?: string): Admission | undefined {
    try {
      let retained = state.registry.forLocation(location);
      if (!retained) {
        let physicalIdentity = observedIdentity;
        if (physicalIdentity === undefined && threadId !== 0) {
          const observed = fs.statSync(location, { bigint: true });
          if (!observed.isFile()) {
            return undefined;
          }
          physicalIdentity = identity(observed);
        }
        exchange(
          location,
          undefined,
          undefined,
          physicalIdentity !== undefined && threadId !== 0
            ? { identity: physicalIdentity, canonicalPath: fs.realpathSync.native(location) }
            : undefined,
        );
        retained = state.registry.forLocation(location);
      }
      if (retained) {
        loadPrepared(retained);
        return retained;
      }
      const observed = runWithMainThreadTask(
        "sync-wait",
        () => fs.statSync(location, { bigint: true }),
        "sqlite-path-admission",
      );
      if (!observed.isFile()) {
        return undefined;
      }
      const key = identity(observed);
      const previous = state.registry.records.get(key);
      if (previous && !isRetired(previous)) {
        state.registry.observeLocation(location, key);
        loadPrepared(previous);
        return previous;
      }
      if (threadId !== 0) {
        return undefined;
      }
      const descriptor =
        state.registry.getDescriptorCustody(key)?.descriptor ?? fs.openSync(location, "r");
      const opened = fs.fstatSync(descriptor, { bigint: true });
      if (!opened.isFile() || identity(opened) !== key) {
        throw new Error("SQLite database changed while retaining its admission identity");
      }
      const record = state.registry.retainDescriptor(
        fs.realpathSync.native(location),
        descriptor,
        opened,
      );
      state.registry.observeLocation(location, record.identity);
      loadPrepared(record);
      return record;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    }
  }

  function resolveAdmissionTarget(location: string, requestedCreate?: boolean) {
    let filename = location;
    let create = requestedCreate;
    if (!filename || filename === ":memory:") {
      return undefined;
    }
    if (filename.startsWith("file:")) {
      const url = new URL(filename);
      if (url.searchParams.get("mode") === "memory") {
        return undefined;
      }
      if (["ro", "rw"].includes(url.searchParams.get("mode") ?? "")) {
        create = false;
      }
      filename = resolveSqliteDatabaseFilePath(filename);
      if (!filename || filename === ":memory:") {
        return undefined;
      }
    }
    return { filename, create };
  }

  function prepareSqliteDatabaseAdmission(
    location: string,
    options: { create?: boolean } = {},
  ): string | undefined {
    const target = resolveAdmissionTarget(location, options.create);
    if (!target) {
      return undefined;
    }
    const { filename, create } = target;
    try {
      const file = fs.statSync(filename, { bigint: true });
      if (!file.isFile()) {
        state.registry.observeLocation(filename, undefined);
        return undefined;
      }
      const observed = identity(file);
      state.registry.observeLocation(filename, observed);
      return observed;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        state.registry.observeLocation(filename, undefined);
        if (!create) {
          return undefined;
        }
        if (threadId !== 0) {
          const managed = state.exchange.getStore() !== undefined;
          exchange(filename, true);
          const opened = prepareSqliteDatabaseAdmission(filename);
          if (managed && opened === undefined) {
            throw new Error(`SQLite worker file creation requires host authority: ${filename}`, {
              cause: error,
            });
          }
          return opened;
        }
        let descriptor: number;
        try {
          descriptor = fs.openSync(filename, "wx+", 0o644);
        } catch (creationError) {
          if (hasErrnoCode(creationError, "EEXIST")) {
            return prepareSqliteDatabaseAdmission(filename);
          }
          throw creationError;
        }
        const opened = fs.fstatSync(descriptor, { bigint: true });
        const record = state.registry.retainDescriptor(
          fs.realpathSync.native(filename),
          descriptor,
          opened,
        );
        markPrepared(record);
        if (prepareSqliteDatabaseAdmission(filename) !== record.identity) {
          throw new Error("SQLite database changed identity during file creation", {
            cause: error,
          });
        }
        sqliteCreatedFiles.getStore()?.set(record.location, record.identity);
        return record.identity;
      }
      throw error;
    }
  }

  return {
    prepareOwnedSqliteDatabaseAdmission,
    prepareSqliteDatabaseAdmissionAsync: (params: Preparation) => prepareDescriptor(params),
    retainPreparedSqliteDatabaseAdmissionLocation,
    prepareSqliteDatabaseAdmission,
    pathAdmission,
  };
}
