import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

export async function openExistingSqliteWorkerBackend(checkout, { databasePath }) {
  const load = (name) =>
    import(new URL(`./src/infra/${name}.ts`, pathToFileURL(`${checkout}/`)).href);
  const { openNodeSqliteDatabase, resolveExistingSqliteFileUri } = await load("node-sqlite");
  const { publishSqliteDatabaseAdmission, captureSqliteDatabaseAdmissions } = await load(
    "sqlite-database-admission",
  );
  const { sqliteDatabaseAdmissionState } = await load("sqlite-database-admission-context");
  const database = openNodeSqliteDatabase(resolveExistingSqliteFileUri(databasePath));
  const version = database.prepare("PRAGMA user_version");
  const key = { name: "benchmark.worker-fact" };
  return {
    execute({ type, input }) {
      const result = version.get().user_version;
      if (type === "publish") {
        publishSqliteDatabaseAdmission(database, key, input);
      } else {
        const exchange = sqliteDatabaseAdmissionState.exchange.getStore();
        assert(exchange);
        const snapshot = captureSqliteDatabaseAdmissions(undefined, { location: databasePath });
        assert.equal(snapshot.length, 1);
        exchange(snapshot);
      }
      return result;
    },
    close() {
      database.close();
    },
  };
}
