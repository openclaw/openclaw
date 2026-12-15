import type { DatabaseSync as HandoffDatabase } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { executeSqliteQuerySync } from "./kysely-sync.js";
import { managedCommandCustody } from "./update-managed-service-handoff-children.js";
import {
  leaseQueries,
  type createManagedHandoffLeaseDatabase,
  type ManagedUpdateLeaseDatabaseIdentity,
} from "./update-managed-service-handoff-database.js";
import type {
  ManagedHandoffLease,
  ManagedHandoffParent,
} from "./update-managed-service-handoff-lease-types.js";
import {
  managedHandoffOriginalGeneration,
  readManagedHandoffOriginalAdmission,
  readOriginalUpdateDependents,
  type ManagedHandoffOriginalAdmission,
} from "./update-managed-service-handoff-original-owner.js";
import type { createManagedHandoffProcessIdentityReader } from "./update-managed-service-handoff-process.js";
import {
  managedHandoffLeaseRow,
  type createManagedHandoffLeaseRows,
} from "./update-managed-service-handoff-rows.js";
import { parseManagedHandoffLeasePayload } from "./update-managed-service-handoff-schema.js";

type CancellationDependencies = Pick<
  ReturnType<typeof createManagedHandoffLeaseRows>,
  "row" | "handle" | "descendants" | "updateRow" | "deleteRow"
> & {
  existingIdentity?: ManagedUpdateLeaseDatabaseIdentity;
  originalUpdateAdmissions: WeakMap<ManagedHandoffLease, ManagedHandoffOriginalAdmission>;
  withDatabase: ReturnType<typeof createManagedHandoffLeaseDatabase>;
  transact: <Result>(db: HandoffDatabase, operation: () => Result) => Result;
  mutationCurrent: (lease: ManagedHandoffParent, db: HandoffDatabase) => boolean;
  storedCurrent: (lease: ManagedHandoffParent, db: HandoffDatabase) => boolean;
  childAliases: (key: string, db: HandoffDatabase) => string[];
  canRelease: (lease: ManagedHandoffLease) => boolean;
  processState: ReturnType<typeof createManagedHandoffProcessIdentityReader>["processState"];
};

export function createManagedHandoffCancellation(deps: CancellationDependencies) {
  const {
    existingIdentity,
    originalUpdateAdmissions,
    withDatabase,
    transact,
    mutationCurrent,
    storedCurrent,
    childAliases,
    canRelease,
    row,
    handle,
    descendants,
    updateRow,
    deleteRow,
    processState,
  } = deps;
  const cancellations = new WeakMap<
    ManagedHandoffLease,
    {
      lease: ManagedHandoffLease;
      retained?: ManagedHandoffLease;
      retainedOriginal?: ManagedHandoffLease;
      release: (paired?: ManagedHandoffLease[]) => boolean;
    }
  >();
  function cancelUpdate(original: ManagedHandoffLease, retained?: ManagedHandoffLease) {
    const admission = readManagedHandoffOriginalAdmission(
      original,
      originalUpdateAdmissions,
      existingIdentity,
      processState,
    );
    if (!admission) {
      return null;
    }
    const lease = admission.original;
    if (
      retained &&
      (retained.key === lease.key ||
        retained.key.includes("/.openclaw-update-child-") ||
        retained.version !== 2 ||
        retained.mutationOriginal ||
        retained.action.kind !== "update" ||
        retained.helper.pid !== process.pid ||
        !isDeepStrictEqual(retained.helper, retained.executor) ||
        processState(retained.helper) !== "live")
    ) {
      return null;
    }
    const previous = cancellations.get(original);
    if (previous) {
      return withDatabase(true, (db) =>
        transact(
          db,
          () =>
            isDeepStrictEqual(previous.retainedOriginal, retained) &&
            storedCurrent(previous.lease, db) &&
            (!previous.retained || storedCurrent(previous.retained, db)),
        ),
      )
        ? previous
        : null;
    }
    const nativeCommand = (child: ManagedHandoffLease, db: HandoffDatabase) => {
      if (
        managedCommandCustody(child) !== "bound" ||
        !/\/\.openclaw-update-child-[a-f0-9-]{36}-command$/.test(child.key)
      ) {
        return false;
      }
      const aliases = childAliases(child.key, db);
      if (!aliases.includes(child.key)) {
        return false;
      }
      return aliases.every((key) => {
        const entry = row(db, key);
        if (!entry) {
          return false;
        }
        const peer = handle(key, entry);
        return (
          peer.version === 2 &&
          peer.owner === child.owner &&
          isDeepStrictEqual(peer.action, child.action) &&
          isDeepStrictEqual(peer.helper, child.helper) &&
          isDeepStrictEqual(peer.executor, child.executor)
        );
      });
    };
    const transitioned = withDatabase(true, (db) =>
      transact(db, () => {
        if (!mutationCurrent(lease, db) || (retained && !mutationCurrent(retained, db))) {
          return null;
        }
        const originalChildren = descendants(db, lease);
        if (
          originalChildren.some((entry) => {
            const child = handle(entry.install_root, entry);
            return (
              child.version !== 2 ||
              child.action.kind !== "update" ||
              (managedCommandCustody(child)
                ? !nativeCommand(child, db)
                : child.action.mutationProtocol !== "original-cancellation-v1")
            );
          })
        ) {
          return null;
        }
        const originalKeys = new Set(originalChildren.map((entry) => entry.install_root));
        if (
          retained &&
          descendants(db, retained).some((entry) => {
            const child = handle(entry.install_root, entry);
            return (
              child.version !== 2 ||
              child.action.kind !== "update" ||
              (managedCommandCustody(child) && !nativeCommand(child, db)) ||
              !childAliases(child.key, db).some((key) => originalKeys.has(key))
            );
          })
        ) {
          return null;
        }
        const transition = (currentRow: ManagedHandoffLease) => {
          const payload = JSON.stringify({
            version: 4,
            helper: currentRow.helper,
            executor: currentRow.executor,
            action: currentRow.action,
            cancellation: managedHandoffOriginalGeneration(currentRow),
          });
          if (!parseManagedHandoffLeasePayload(payload)) {
            throw new Error("Original cancellation payload is invalid");
          }
          const updatedAt = Math.max(Date.now(), currentRow.updatedAt + 1);
          if (!updateRow(db, currentRow, { payload_json: payload, updated_at: updatedAt })) {
            throw new Error("Original cancellation generation changed");
          }
          return handle(currentRow.key, {
            owner: currentRow.owner,
            payload_json: payload,
            updated_at: updatedAt,
          });
        };
        return { lease: transition(lease), retained: retained ? transition(retained) : undefined };
      }),
    );
    if (!transitioned) {
      return null;
    }
    const generations = [
      transitioned.lease,
      ...(transitioned.retained ? [transitioned.retained] : []),
    ];
    const successor = {
      ...transitioned,
      retainedOriginal: retained ? structuredClone(retained) : undefined,
      release: (paired: ManagedHandoffLease[] = []) =>
        withDatabase(true, (db) =>
          transact(db, () => {
            if (
              processState(lease.helper) !== "live" ||
              [lease, ...(retained ? [retained] : [])].some((parent) =>
                readOriginalUpdateDependents(parent, db).some(
                  (key) => !paired.some((item) => item.key === key),
                ),
              ) ||
              new Set([...generations, ...paired].map((item) => item.key)).size !==
                generations.length + paired.length ||
              paired.some(
                (item) =>
                  item.version !== 2 ||
                  !isDeepStrictEqual(
                    item.mutationOriginal,
                    managedHandoffOriginalGeneration(lease),
                  ) ||
                  !canRelease(item) ||
                  !storedCurrent(item, db) ||
                  descendants(db, item).length > 0 ||
                  readOriginalUpdateDependents(item, db).length > 0,
              ) ||
              generations.some(
                (generation) =>
                  !storedCurrent(generation, db) || descendants(db, generation).length > 0,
              )
            ) {
              return false;
            }
            for (const generation of [...generations, ...paired]) {
              if (!deleteRow(db, generation.key, managedHandoffLeaseRow(generation))) {
                throw new Error("Original cancellation settlement changed");
              }
            }
            return true;
          }),
        ),
    };
    cancellations.set(original, successor);
    return successor;
  }
  return cancelUpdate;
}

export function readCancelledUpdateFamily(
  db: HandoffDatabase,
  origin: ManagedHandoffLease,
  deps: Pick<CancellationDependencies, "handle" | "descendants"> & {
    childAliases: (key: string, db: HandoffDatabase) => string[];
  },
): ManagedHandoffLease[] {
  const rows = executeSqliteQuerySync(
    db,
    leaseQueries(db)
      .selectFrom("managed_update_handoffs")
      .select(["install_root", "owner", "payload_json", "updated_at"]),
  ).rows.flatMap((row) => {
    const payload = parseManagedHandoffLeasePayload(row.payload_json);
    return payload ? [{ row, payload }] : [];
  });
  const generations = rows.flatMap(({ row, payload }) =>
    payload.version === 4 &&
    isDeepStrictEqual(payload.helper, origin.helper) &&
    isDeepStrictEqual(payload.executor, origin.executor)
      ? [deps.handle(row.install_root, row)]
      : [],
  );
  const cancelled = generations.flatMap((lease) =>
    lease.version === 4 ? [lease.cancellation] : [],
  );
  const dependents = rows.flatMap(({ row, payload }) =>
    payload.version === 2 &&
    cancelled.some((generation) => isDeepStrictEqual(payload.mutationOriginal, generation))
      ? [deps.handle(row.install_root, row)]
      : [],
  );
  const roots = [...generations, ...dependents];
  const family = new Map(roots.map((lease) => [lease.key, lease]));
  for (const root of roots) {
    for (const entry of deps.descendants(db, root)) {
      family.set(entry.install_root, deps.handle(entry.install_root, entry));
    }
  }
  for (const lease of family.values()) {
    if (
      lease.version === 3 ||
      lease.action.kind !== "update" ||
      deps.childAliases(lease.key, db).some((key) => !family.has(key))
    ) {
      throw new Error(
        `Cancelled update custody includes unsupported custody at ${lease.key}; keep the handoff database and retained artifacts.`,
      );
    }
  }
  return [...family.values()].toSorted((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
}
