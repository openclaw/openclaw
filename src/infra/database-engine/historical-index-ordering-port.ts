import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { openEngineStore, readEngineAnchor } from "./open.js";
import type { PortDescriptor } from "./port-descriptor.js";
import { withLegacyPostgresIndexOrdering } from "./postgres-index-ordering.js";

export function historicalIndexOrderingPort(
  descriptor: PortDescriptor,
  version: number,
  postgres: string,
  policy: "sqlite" | "schema-nullability" | "current" = "sqlite",
): PortDescriptor {
  return {
    ...descriptor,
    version,
    postData:
      policy === "current"
        ? descriptor.postData
        : withLegacyPostgresIndexOrdering(descriptor.postData, policy, descriptor.preData),
    inspectSqliteSource: undefined,
    migrateSqliteSource: undefined,
    admit(file, input) {
      if (!input) {
        return;
      }
      withEngineStoreAdmission(() => {
        using anchor = openNodeSqliteDatabase(file);
        const db = openEngineStore({
          anchor,
          input,
          schema: {
            id: descriptor.id,
            version,
            sqlite: descriptor.sqlite,
            postgres:
              policy === "current" ? postgres : withLegacyPostgresIndexOrdering(postgres, policy),
          },
          existingOnly: true,
          inspectSqlite: () => ({
            hasEngineAnchor: Boolean(readEngineAnchor(anchor)),
            hasExistingData: false,
          }),
          prepareAnchor: () => {},
          openSqlite: () => {},
        });
        if (db !== anchor) {
          db.close();
        }
      });
    },
  };
}
