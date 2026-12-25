import type { DatabaseSync } from "node:sqlite";
import type { WorkboardDatabasePortApi } from "@openclaw/workboard-contract";
import { loadBundledPluginPublicArtifactModuleSync } from "../../plugins/public-surface-loader.js";
import { historicalIndexOrderingPort } from "./historical-index-ordering-port.js";
import { DatabasePortDataError, type PortDescriptor } from "./port-descriptor.js";
import { expectedPostgresCatalog } from "./postgres-catalog.js";
import type { DatabaseEngineInput } from "./types.js";
import metadata from "./workboard-port.generated.json" with { type: "json" };

export async function loadDescriptor(sourceVersion = metadata.version): Promise<PortDescriptor> {
  if (sourceVersion !== metadata.version && sourceVersion !== 4 && sourceVersion !== 3) {
    throw new DatabasePortDataError(
      `Missing workboard PostgreSQL backup descriptor for version ${sourceVersion}`,
    );
  }
  const api = loadBundledPluginPublicArtifactModuleSync<{
    workboardDatabasePortApi: WorkboardDatabasePortApi<DatabaseSync, DatabaseEngineInput>;
  }>({ dirName: "workboard", artifactBasename: "database-port-api.js" }).workboardDatabasePortApi;
  const { postgres } = api;
  const descriptor: PortDescriptor = {
    ...metadata,
    preData: postgres.slice(metadata.preData[0], metadata.preData[1]),
    postData: postgres.slice(metadata.postData[0], metadata.postData[1]),
    expectedCatalog: expectedPostgresCatalog(metadata),
    inspectSqliteSource(db) {
      try {
        return api.inspectWorkboardPortSource(db);
      } catch (error) {
        if (error instanceof api.WorkboardPortSchemaError) {
          throw new DatabasePortDataError(error.message);
        }
        throw error;
      }
    },
    migrateSqliteSource: (file) => api.admitWorkboardPort(file),
    admit: (file, input) => api.admitWorkboardPort(file, input),
  };
  if (sourceVersion === metadata.version) {
    return descriptor;
  }
  const previous = api.version4;
  const split = previous.postgres.indexOf("CREATE INDEX");
  const tables = metadata.tables.map((table) => {
    const columns = table.columns.filter((column) => !column.name.endsWith("session_key_lookup"));
    return { ...table, columns, indexes: table.indexes - (table.columns.length - columns.length) };
  });
  return historicalIndexOrderingPort(
    {
      ...descriptor,
      tables,
      sqlite: previous.sqlite,
      preData: previous.postgres.slice(0, split),
      postData: previous.postgres.slice(split),
      expectedCatalog: expectedPostgresCatalog({ ...metadata, tables }),
    },
    sourceVersion,
    previous.postgres,
    sourceVersion === 4 ? "current" : "sqlite",
  );
}
