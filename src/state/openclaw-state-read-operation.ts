import path from "node:path";
import { requireNativeDatabaseFile } from "../infra/database-engine/physical-facts.js";
import {
  getStateDatabaseSchemaLease,
  prepareStateDatabaseReadAccess,
} from "../infra/gateway-state-owner.js";
import { statIfExists } from "../infra/path-existence.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { readSqliteDatabaseCleanClose } from "../infra/sqlite-database-admission.js";
import { throwSqliteLifecycleErrors } from "../infra/sqlite-lifecycle-errors.js";
import { hasVerifiedLiveSqliteOwner } from "../infra/sqlite-live-owner.js";
import { retainSnapshotTempDirectory } from "../infra/sqlite-readonly-location-cleanup.js";
import { prepareSqliteReadOnlyLocationFromOwnedDatabase } from "../infra/sqlite-readonly-location.js";
import type { AsyncPreparedSqliteReadOnlyLocation } from "../infra/sqlite-readonly-location.types.js";
import { runSqliteReadOnlyOperation } from "../infra/sqlite-readonly-worker.js";
import { isUpdateRunAdmissionReadCommand } from "../infra/update-run-admission.types.js";
import { prepareStateReadAdmission } from "./artifact-preserving-state-reads.js";
import {
  borrowOpenClawStateDatabaseForAsyncRead,
  retainOpenClawStateDatabaseForIndependentRead,
  openClawStateDatabaseCache,
  registerOpenClawStateDatabaseAsyncResource,
} from "./openclaw-state-db-cache.js";
import { isStatePostgres } from "./openclaw-state-db-engine.js";
import { canReadWarmNativeSourceIndependently } from "./openclaw-state-db-readonly-reuse.js";
import { captureOpenClawStateReadSource } from "./openclaw-state-read-worker.js";
import type {
  OpenClawStateReadAuthority,
  OpenClawStateReadCommand,
  OpenClawStateReadOptions,
  OpenClawStateReadOutcome,
  OpenClawStateReadReceipt,
  OpenClawStateReadReply,
  ReadResource,
  RetainedReadScope,
} from "./openclaw-state-read.types.js";
import type { captureOpenClawStateReadWorkerContext } from "./openclaw-state-worker-context.js";
import {
  hydrateOpenClawStateWorkerError,
  retainOpenClawStateWorkerErrorPayload,
} from "./openclaw-state-worker-error.js";

export type OpenClawStateReadCompletion = Promise<OpenClawStateReadReply | undefined>;

export type StateReadReply<Type extends OpenClawStateReadCommand["type"]> = Extract<
  OpenClawStateReadReply,
  { ok: true }
> & { type: Type };

export function isStateReadReply<Type extends OpenClawStateReadCommand["type"]>(
  reply: OpenClawStateReadReply,
  type: Type,
): reply is StateReadReply<Type> {
  return reply.ok && reply.type === type;
}

type Selection = {
  pathname: string;
  snapshot?: {
    postgresSnapshot?: string;
    location: string;
    cleanupRoot?: string;
    release?(): void | Promise<void>;
  };
  scopes: RetainedReadScope[];
  context: ReturnType<typeof captureOpenClawStateReadWorkerContext>;
  snapshotPreparation?: "awaited";
  onChunk?: OpenClawStateReadOptions["onChunk"];
  onChunkAsync?: OpenClawStateReadOptions["onChunkAsync"];
  controller: AbortController;
  signal: AbortSignal;
  callerSignal?: AbortSignal;
  receipt: OpenClawStateReadReceipt;
  mapError: OpenClawStateReadOptions["mapError"];
};

/** Adopts the producer's command and joins the query and cleanup before releasing its snapshot. */
export function startOpenClawStateReadOperation(
  command: OpenClawStateReadCommand,
  selection: Selection,
): OpenClawStateReadCompletion {
  const { pathname, snapshot, scopes, context, controller, signal, receipt } = selection;
  type ReadTransport = ReturnType<
    ReturnType<typeof captureOpenClawStateReadSource>["createTransport"]
  >;
  let transport: ReadTransport | undefined;
  let unregisterSource: (() => void) | undefined;
  let borrowed: ReturnType<typeof retainOpenClawStateDatabaseForIndependentRead>;
  let prepared: AsyncPreparedSqliteReadOnlyLocation | undefined;
  let retirement: Promise<void> | undefined;
  let releasePreparedSource: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  let stateAccess: Awaited<ReturnType<typeof prepareStateDatabaseReadAccess>>;
  let cleaned = false;
  const authority: OpenClawStateReadAuthority = {
    signal,
    assertCurrent() {
      signal.throwIfAborted();
      context.maintenanceScope?.assertAdmission();
      context.admission.assertCurrent();
      openClawStateDatabaseCache.assertOpenClawStateDatabaseOpenAllowed(
        pathname,
        "cached-read",
        stateAccess,
      );
    },
  };

  const closeTransport = async () => {
    if (!transport) {
      return;
    }
    retirement ??= transport.startClose();
    try {
      await retirement;
    } catch (error) {
      retirement = undefined;
      throw error;
    }
  };

  const cleanup = (): Promise<void> => {
    if (cleaned) {
      return Promise.resolve();
    }
    return (closing ??= (async () => {
      await closeTransport();
      releasePreparedSource?.();
      releasePreparedSource = undefined;
      if (prepared) {
        const removed = await prepared.cleanupAsync();
        if (!removed) {
          throw new Error(
            `Shared-state read snapshot cleanup failed: ${prepared.cleanupRoot ?? pathname}`,
          );
        }
        prepared = undefined;
      }
      borrowed?.release();
      await snapshot?.release?.();
      cleaned = true;
      unregister();
      unregisterSource?.();
      for (const scope of scopes) {
        scope.resources.delete(resource);
      }
    })().finally(() => {
      closing = undefined;
    }));
  };
  const resource: ReadResource = {
    async close() {
      controller.abort(new Error("Shared-state read admission closed"));
      await closeTransport();
      // The public result reports query failures; shutdown still joins native cleanup.
      await producer.catch(() => undefined);
      await cleanup();
    },
  };
  const unregister = registerOpenClawStateDatabaseAsyncResource({
    async close(identity) {
      if (
        !identity ||
        identity.key === context.admission.identity.key ||
        identity.canonicalPath === context.admission.identity.canonicalPath
      ) {
        await resource.close();
      }
    },
  });
  context.maintenanceScope?.own(resource, "shared-resources", () => resource.close());
  for (const scope of scopes) {
    scope.resources.add(resource);
  }

  function consume(read: OpenClawStateReadOutcome): OpenClawStateReadReply {
    const admitted =
      "error" in read
        ? read.sourceAdmitted
        : read.value.type !== "admit" && read.value.sourceAdmitted;
    if (admitted === true) {
      receipt.phase = "read";
    } else if (admitted === false && receipt.phase !== "read") {
      receipt.phase = "before-read";
    }
    if ("error" in read) {
      throw read.error;
    }
    if (admitted === true) {
      borrowed?.observe();
    }
    return read.value;
  }

  async function query(selectedTransport: ReadTransport) {
    if (prepared) {
      releasePreparedSource = retainSnapshotTempDirectory(
        prepared.cleanupRoot ?? path.dirname(prepared.location),
      );
    }
    receipt.phase = command.type === "admit" ? "before-read" : "unobserved";
    const read = selectedTransport.startRead(
      {
        context,
        location: prepared?.location ?? snapshot?.location ?? pathname,
        checkFreshAdmission: !borrowed,
        expectedIdentity:
          (!snapshot && !prepared) || snapshot?.location === pathname
            ? context.admission.identity.key
            : undefined,
        snapshotRoot: prepared?.cleanupRoot ?? snapshot?.cleanupRoot,
        postgresSnapshot: snapshot?.postgresSnapshot,
      },
      authority,
    );
    return consume(await read);
  }

  async function run(): OpenClawStateReadCompletion {
    const source = captureOpenClawStateReadSource();
    const selectedTransport = source.createTransport(
      command,
      selection.onChunk,
      selection.onChunkAsync,
      selection.snapshotPreparation === "awaited",
    );
    transport = selectedTransport;
    unregisterSource = source.own(() => resource.close());
    stateAccess = await prepareStateDatabaseReadAccess(context.admission);
    signal.throwIfAborted();
    context.maintenanceScope?.assertAdmission();
    context.admission.assertCurrent();
    if (command.type === "admit") {
      return query(selectedTransport);
    }
    const metadataRead =
      command.type === "plugins.metadata.read" ||
      command.type === "config.health.read" ||
      isUpdateRunAdmissionReadCommand(command);
    // The command holds this database, but its snapshot child cannot prove that from a PID alone.
    const privateMetadata =
      metadataRead &&
      !isStatePostgres() &&
      stateAccess?.role === "agent-embedded" &&
      !stateAccess.processNamespace;
    const inspection = context.artifactPreservingReads || privateMetadata;
    const native =
      !snapshot && inspection
        ? borrowOpenClawStateDatabaseForAsyncRead(pathname, "cached-read", stateAccess)
        : undefined;
    borrowed =
      native ??
      (!snapshot && !inspection
        ? retainOpenClawStateDatabaseForIndependentRead(pathname, "cached-read", stateAccess)
        : undefined);
    const nativeDatabase =
      native?.database ??
      (borrowed
        ? openClawStateDatabaseCache.getCachedOpenClawStateDatabase(pathname, { readOnly: true })
        : undefined);
    const independentWarmSource =
      nativeDatabase &&
      canReadWarmNativeSourceIndependently(
        nativeDatabase,
        pathname,
        context.admission.identity.key,
      );
    if (!snapshot && !borrowed) {
      const admitExisting = prepareStateReadAdmission(pathname, signal, async () => {
        if (await statIfExists(pathname)) {
          return true;
        }
        // A schema owner can create the missing database. Check again after it releases.
        authority.assertCurrent();
        return false;
      });
      if (!(await admitExisting())) {
        return undefined;
      }
    }
    if (!snapshot && !independentWarmSource) {
      // The live Gateway reads its own plugin ledger through the shared-state worker.
      // External and sealed readers still need the isolated startup inspection.
      const ownedPluginRead = context.liveStateReads && stateAccess?.role === "gateway";
      const currentMetadata =
        !isStatePostgres() &&
        metadataRead &&
        !privateMetadata &&
        !(command.type === "plugins.metadata.read" && ownedPluginRead) &&
        !context.existingSchemaPath &&
        !context.maintenanceScope &&
        !getStateDatabaseSchemaLease(pathname) &&
        (!nativeDatabase ||
          (!isPostgresSqlConnection(nativeDatabase.db) &&
            canReadWarmNativeSourceIndependently(
              nativeDatabase,
              pathname,
              context.admission.identity.key,
            ))) &&
        (hasVerifiedLiveSqliteOwner(pathname) || readSqliteDatabaseCleanClose(pathname));
      if (inspection && (!native || currentMetadata)) {
        await selectedTransport.startValidateFresh(context, authority);
      }
      if (currentMetadata) {
        // Metadata reads pin the admitted live source in an isolated child.
        authority.assertCurrent();
        const inspected = await runSqliteReadOnlyOperation(
          pathname,
          { type: "startupMetadata.readCurrent", input: command },
          {
            source: "canonical",
            expectedIdentity: context.admission.identity.key,
            env: context.environment,
            signal,
          },
        );
        authority.assertCurrent();
        if (inspected) {
          const result = inspected.value;
          if (!result.ok) {
            const error = new Error("Startup metadata inspection failed");
            retainOpenClawStateWorkerErrorPayload(error, result.error);
            return consume({
              error: hydrateOpenClawStateWorkerError(error, { includeOrdinary: true }),
              sourceAdmitted: result.sourceAdmitted,
            });
          }
          return consume({
            value: {
              ok: true,
              sourceAdmitted: true,
              ...result.result,
            },
          });
        }
      }
    }
    if (nativeDatabase && !independentWarmSource) {
      if (isPostgresSqlConnection(nativeDatabase.db)) {
        requireNativeDatabaseFile("postgres", "file-snapshot");
      }
      // A replaced path names a different database than the retained owner handle.
      prepared = await prepareSqliteReadOnlyLocationFromOwnedDatabase(
        nativeDatabase.db,
        authority.assertCurrent,
        signal,
        "async",
      );
    }
    return query(selectedTransport);
  }

  const producer = run();
  return (async () => {
    let value: OpenClawStateReadReply | undefined;
    const errors: unknown[] = [];
    try {
      value = await producer;
    } catch (error) {
      errors.push(error);
    }
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
    throwSqliteLifecycleErrors(errors, "Shared-state read and cleanup failed");
    selection.callerSignal?.throwIfAborted();
    return value;
  })().catch((error: unknown) => {
    throw selection.mapError ? selection.mapError(error, receipt.phase) : error;
  });
}
