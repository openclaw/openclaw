import { createHash } from "node:crypto";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { DB } from "./openclaw-state-db.generated.js";
import { createOpenClawStateSchemaEnsurer } from "./openclaw-state-feature-schema-ensure.js";
import { userProfilesDb } from "./user-profiles-internal.js";
import type { WorkerWriteOperationContext } from "./worker-operation-registry.js";

const table = "pwa_icon_slots";
const queries = (db: EngineConnection) => getNodeSqliteKysely<Pick<DB, typeof table>>(db);
const ensure = createOpenClawStateSchemaEnsurer({ table, operationLabel: "pwaIcon.schema.ensure" });

export const pwaIconReadOperations = {
  "pwaIcon.tokens": (_input: undefined, db: EngineConnection) => ({
    type: "pwaIcon.tokens" as const,
    tokens: tableExists(db, table)
      ? executeSqliteQuerySync(db, queries(db).selectFrom(table).select("token")).rows.map(
          (row) => row.token,
        )
      : [],
  }),
};

function iconProfileKey(profileId: string): string {
  return createHash("sha256").update(profileId).digest("hex");
}

export function retirePwaIconSlots(db: EngineConnection, profileIds: readonly string[]): void {
  if (tableExists(db, table)) {
    executeSqliteQuerySync(
      db,
      queries(db).deleteFrom(table).where("profile_key", "in", profileIds.map(iconProfileKey)),
    );
  }
}

type Change = { profileId: string; device: string; token: string | null; reset?: "profile" };
export const pwaIconOperations = {
  "pwaIcon.retireIncomplete": (tokens: readonly string[], context: WorkerWriteOperationContext) =>
    context.writeAdmitted(
      ({ db }) => {
        executeSqliteQuerySync(db, queries(db).deleteFrom(table).where("token", "in", tokens));
      },
      { operationLabel: "pwaIcon.retireIncomplete" },
    ),
  "pwaIcon.change": (input: Change, context: WorkerWriteOperationContext) => {
    if (input.token !== null) {
      ensure({ ...context.stateOptions(), database: context.open() });
    }
    return context.writeAdmitted(
      ({ db }) => {
        const k = queries(db);
        const { profileId, device, token } = input;
        const profileKey = iconProfileKey(profileId);
        if (token === null) {
          if (!tableExists(db, table)) {
            return { status: "ok", previous: [] } as const;
          }
          const remove = k
            .deleteFrom(table)
            .where("profile_key", "=", profileKey)
            .returning("token");
          const previous = executeSqliteQuerySync(
            db,
            input.reset === "profile" ? remove : remove.where("device_key", "=", device),
          ).rows;
          return { status: "ok", previous } as const;
        }
        if (
          tableExists(db, "user_profiles") &&
          executeSqliteQueryTakeFirstSync(
            db,
            userProfilesDb(db)
              .selectFrom("user_profiles")
              .select("merged_into")
              .where("id", "=", profileId),
          )?.merged_into
        ) {
          return { status: "retired" } as const;
        }
        const previous = executeSqliteQueryTakeFirstSync(
          db,
          k
            .selectFrom(table)
            .select("token")
            .where("profile_key", "=", profileKey)
            .where("device_key", "=", device),
        );
        if (!previous) {
          const counts = k.selectFrom(table).select((eb) => eb.fn.countAll<number>().as("n"));
          if (
            Number(executeSqliteQueryTakeFirstSync(db, counts)?.n) >= 128 ||
            Number(
              executeSqliteQueryTakeFirstSync(db, counts.where("profile_key", "=", profileKey))?.n,
            ) >= 8
          ) {
            return { status: "full" } as const;
          }
        }
        executeSqliteQuerySync(
          db,
          k
            .insertInto(table)
            .values({ profile_key: profileKey, device_key: device, token })
            .onConflict((conflict) =>
              conflict.columns(["profile_key", "device_key"]).doUpdateSet({ token }),
            ),
        );
        return { status: "ok", previous: previous ? [previous] : [] } as const;
      },
      { operationLabel: "pwaIcon.change" },
    );
  },
};
