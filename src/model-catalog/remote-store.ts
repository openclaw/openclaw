import { readRemoteModelCatalogReceipt } from "../state/config-machine-state-row.js";
import {
  executeExistingOpenClawStateRead,
  isArtifactPreservingStateRead,
  withArtifactPreservingStateReads,
  withExistingOpenClawStateDatabaseReadOnly,
} from "../state/openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import {
  readRemoteModelCatalogInDatabase,
  type RemoteModelCatalogSnapshot,
  type RemoteModelCatalogStoreRow,
} from "./remote-store.read.worker.js";

export type { RemoteModelCatalogSnapshot } from "./remote-store.read.worker.js";

export type RemoteModelCatalogWriteResult =
  | { status: "written" }
  | { status: "retained-newer"; row: RemoteModelCatalogStoreRow };

const snapshots = new WeakMap<
  object,
  Map<
    OpenClawStateWorkerContext["databaseEngineSelection"],
    { row: RemoteModelCatalogStoreRow | undefined }
  >
>();

/** Synchronous boot snapshot capture and offline inspection only; refreshes use the worker. */
export function readRemoteModelCatalog(
  options: OpenClawStateDatabaseOptions = {},
): RemoteModelCatalogStoreRow | undefined {
  return withExistingOpenClawStateDatabaseReadOnly(
    ({ db }) => readRemoteModelCatalogInDatabase(db),
    options,
  );
}

/** Read through the existing shared-state owner, retaining the originally selected store. */
export async function readRemoteModelCatalogAsync(
  context: OpenClawStateWorkerContext,
): Promise<RemoteModelCatalogStoreRow | undefined> {
  const artifactPreservingReadOnly = isArtifactPreservingStateRead();
  const receipt =
    !artifactPreservingReadOnly &&
    !context.artifactPreservingReads &&
    !context.maintenanceScope &&
    !context.existingSchemaPath
      ? readRemoteModelCatalogReceipt(context.admission.databasePath)
      : undefined;
  const cached = receipt && snapshots.get(receipt)?.get(context.databaseEngineSelection);
  if (cached) {
    context.admission.assertCurrent();
    return cached.row && { ...cached.row };
  }
  const read = () =>
    executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env: context.environment },
      { type: "modelCatalog.remote.read", input: undefined },
      { context, current: true },
    );
  const result = await (context.artifactPreservingReads && !artifactPreservingReadOnly
    ? withArtifactPreservingStateReads(read)
    : read());
  const row = result?.row;
  if (receipt) {
    // An overtaking write retires this captured receipt; the next read reloads.
    const selected = snapshots.get(receipt) ?? new Map();
    selected.set(context.databaseEngineSelection, { row: row && { ...row } });
    snapshots.set(receipt, selected);
  }
  return row;
}

export type RemoteModelCatalogCheck = {
  expected: Pick<
    RemoteModelCatalogStoreRow,
    "source_url" | "generated_at" | "etag" | "last_modified"
  >;
  etag?: string | null;
  lastModified?: string | null;
};

export async function writeRemoteModelCatalogAsync(
  row: RemoteModelCatalogSnapshot,
  context: OpenClawStateWorkerContext,
): Promise<RemoteModelCatalogWriteResult> {
  const input = { ...row };
  const { runOpenClawStateWorkerOperation } =
    await import("../state/openclaw-state-worker-store.js");
  const { createSqliteWorkerWriteAdmission } = await import("../infra/sqlite-worker-store.js");
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "modelCatalog.remote.write", input }),
    {
      createAdmission: createSqliteWorkerWriteAdmission(
        () => context.admission.assertCurrent(),
        [context.admission.databasePath],
      ),
    },
  );
}

export async function markRemoteModelCatalogCheckedAsync(
  checkedAt: number,
  metadata: RemoteModelCatalogCheck,
  context: OpenClawStateWorkerContext,
): Promise<boolean> {
  const input = {
    checkedAt,
    metadata: {
      ...metadata,
      expected: {
        source_url: metadata.expected.source_url,
        generated_at: metadata.expected.generated_at,
        etag: metadata.expected.etag,
        last_modified: metadata.expected.last_modified,
      },
    },
  };
  const { runOpenClawStateWorkerOperation } =
    await import("../state/openclaw-state-worker-store.js");
  const { createSqliteWorkerWriteAdmission } = await import("../infra/sqlite-worker-store.js");
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "modelCatalog.remote.markChecked", input }),
    {
      createAdmission: createSqliteWorkerWriteAdmission(
        () => context.admission.assertCurrent(),
        [context.admission.databasePath],
      ),
    },
  );
}
