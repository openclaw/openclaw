import fs, { type BigIntStats } from "node:fs";
import { fileURLToPath } from "node:url";
import { threadId } from "node:worker_threads";
import { createDeferredCore } from "../shared/deferred.js";
import {
  getDeletedAgentDatabaseOwner,
  isDeletedAgentDatabasePath,
} from "./agent-database-readers.js";
import { hasErrnoCode } from "./errno.js";
import { runWithMainThreadTask } from "./main-thread-stall.js";
import {
  readSqliteCleanCloseSealAsync,
  type SqliteCleanCloseSealRefusal,
} from "./sqlite-clean-close-seal.js";
import {
  exchangeSqliteDatabaseAdmission as exchange,
  sqliteDatabaseAdmissionState as state,
} from "./sqlite-database-admission-context.js";
import {
  readSqliteDatabaseAdmissionIdentity as identity,
  isSqliteDatabaseAdmissionRetired as isRetired,
  type Admission,
  type SqliteDatabaseAdmissionLocation,
} from "./sqlite-database-admission-record.js";
import type { SqliteDatabaseCleanCloseSeals } from "./sqlite-database-admission-seal.js";
import { createSqliteLifecycleAggregateError } from "./sqlite-lifecycle-errors.js";
import {
  assertDatabaseFileIdentity,
  inspectDatabasePathIdentity,
  readDatabaseIdentityBirthtime,
  type DatabaseFileIdentity,
  type DatabasePathIdentity,
} from "./sqlite-worker-identity.js";

/** Resolve SQLite's absolute URLs and encoded filename form at filesystem boundaries. */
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

/** Physical admission uses the existing host registry and its single restart-proof owner. */
export function createSqliteDatabaseDescriptorOwner(
  seals: Pick<SqliteDatabaseCleanCloseSeals, "load" | "markLoaded" | "isLoaded">,
) {
  /** Private staging owners await this before dispatching any native consumer of the file.
   * Sync public/offline callers retain their existing entry; they must not open this private token
   * during its first preparation. This is not an asynchronous worker-message receiver.
   */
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
    retiredAgentCustody?: { agentId: string; assertCurrent(): void };
    create?: {
      authorize(canonicalPath: string): void | Promise<void>;
      created?(identity: DatabasePathIdentity): void;
    };
  };

  /** The caller owns permission to create; ordinary turn preparation observes absence only. */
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
        // Worker adapters keep borrowing host custody through the existing synchronous exchange.
        // Missing-file creation still belongs to their subsequent native-open grant.
        if (creator) {
          throw new Error("SQLite descriptor creation belongs to the host");
        }
        pathAdmission(filename, key);
        params.assertCurrent();
        return observed;
      }
      const retiredAgentId = privateStaging ? undefined : getDeletedAgentDatabaseOwner(filename);
      const retiredAgentCustody =
        retiredAgentId === undefined ? undefined : params.retiredAgentCustody;
      if (retiredAgentId !== undefined && retiredAgentCustody?.agentId !== retiredAgentId) {
        return undefined;
      }
      retiredAgentCustody?.assertCurrent();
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
        // Register before submission; cancellation must join reads as well as CREATE.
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
        if (privateStaging) {
          // No native consumer can open this private token before publication.
          rollbackDescriptor = acquired;
        } else if (!custody) {
          // Ordinary fd custody survives cancellation without publishing native admission.
          state.registry.retainDescriptorCustody(observed.canonicalPath, descriptor, opened);
          retained = true;
        }
        const physical = exists ? observed : fileIdentity(opened, observed.canonicalPath);
        let refusal: SqliteCleanCloseSealRefusal | undefined;
        const seal = exists
          ? await readSqliteCleanCloseSealAsync(physical.canonicalPath, opened, (reason) => {
              refusal = reason;
            })
          : undefined;
        const checkpointedSchemaVersion = seal
          ? await new Promise<number | undefined>((resolve) => {
              const cookie = Buffer.alloc(4);
              // Use the retained fd: closing a second one can release SQLite's locks.
              fs.read(descriptor, cookie, 0, cookie.length, 40, (error, bytesRead) => {
                resolve(!error && bytesRead === cookie.length ? cookie.readInt32BE() : undefined);
              });
            })
          : undefined;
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
        retiredAgentCustody?.assertCurrent();
        if (!privateStaging && getDeletedAgentDatabaseOwner(filename) !== retiredAgentId) {
          return undefined;
        }
        const record = state.registry.retainDescriptor(physical.canonicalPath, descriptor, opened);
        rollbackDescriptor = undefined;
        state.registry.observeLocation(filename, record.identity);
        if (exists) {
          seals.load(record, { seal, refusal, checkpointedSchemaVersion });
        } else {
          seals.markLoaded(record);
          creator?.created?.(physical);
        }
        return physical;
      } catch (error) {
        if (acquired === undefined && creator && hasErrnoCode(error, "EEXIST")) {
          return prepare();
        }
        if (acquired !== undefined && !retained) {
          // An unverified returned fd may alias a live SQLite lock and must not close.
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
        // Seal reads also use the fd. Release the join only after its last use.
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

  /** Consume already prepared physical custody without beginning another filesystem operation. */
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
    if (!custody || !seals.isLoaded(custody)) {
      return false;
    }
    if (observedLocation) {
      if (expected) {
        assertDatabaseFileIdentity(custody.file, expected);
      }
      const canonicalPath = observedLocation.canonicalPath;
      const retained =
        bound?.racingDescriptor === custody.racingDescriptor
          ? bound
          : state.registry.retainDescriptor(canonicalPath, custody.descriptor, custody.file);
      state.registry.observeLocation(canonicalPath, retained.identity);
      state.registry.observeLocation(location, retained.identity);
      seals.markLoaded(retained);
      return true;
    }
    if (
      bound &&
      expected?.birthtime !== undefined &&
      bound.physicalIdentity.key === expected.key &&
      bound.physicalIdentity.birthtime === expected.birthtime &&
      custody.descriptor === bound.descriptor
    ) {
      // Bound workers already checked this identity; unbound opens discover the current file.
      seals.markLoaded(bound);
      return true;
    }
    return false;
  }

  function pathAdmission(location: string, observedIdentity?: string): Admission | undefined {
    try {
      let retained = state.registry.forLocation(location);
      if (!retained) {
        if (isDeletedAgentDatabasePath(resolveSqliteDatabaseFilePath(location))) {
          return undefined;
        }
        let physicalIdentity = observedIdentity;
        if (physicalIdentity === undefined && threadId !== 0) {
          const observed = fs.statSync(location, { bigint: true });
          if (!observed.isFile()) {
            return undefined;
          }
          physicalIdentity = identity(observed);
        }
        // Native workers identify the file so the host can reuse retained descriptor custody.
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
        seals.load(retained);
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
        seals.load(previous);
        return previous;
      }
      // A worker's unmanaged descriptors close on exit and can release sibling SQLite POSIX locks.
      // Core workers borrow host custody through the existing exchange; raw workers keep native checks.
      if (threadId !== 0) {
        return undefined;
      }
      const descriptor =
        state.registry.getDescriptorCustody(key)?.descriptor ?? fs.openSync(location, "r");
      // Never close a source descriptor while another native connection may hold POSIX locks.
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
      seals.load(record);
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

  /** Bracket native open so a pathname swap cannot lend the replacement file's admission. */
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
          // Match SQLite's Unix creation mode, including the process umask.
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
        seals.markLoaded(record);
        if (prepareSqliteDatabaseAdmission(filename) !== record.identity) {
          throw new Error("SQLite database changed identity during file creation", {
            cause: error,
          });
        }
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
