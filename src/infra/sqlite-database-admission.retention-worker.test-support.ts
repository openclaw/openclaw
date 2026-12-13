import type { MessagePort } from "node:worker_threads";

export function admissionWorker(body: string) {
  return `const { parentPort, workerData } = require("node:worker_threads");
     (async () => {
       const { register } = await import(workerData.loader);
       register();
       const { openNodeSqliteDatabase } = await import(workerData.native);
       const { withSqliteDatabaseAdmissionExchange, readSqliteDatabaseScopedWriteToken,
         retireSqliteDatabaseAdmissionForPath } = await import(workerData.admission);
       const { exchangeSqliteDatabaseAdmissions } = await import(workerData.relay);
       const exchange = (callback) => withSqliteDatabaseAdmissionExchange(
         (records, location, create, observedLocation) =>
           exchangeSqliteDatabaseAdmissions(workerData.port, records, location, create, observedLocation),
         callback,
       );
${body}
     })().catch((error) => { throw error; });`;
}

export function workerOptions(
  location: string,
  port: MessagePort,
  extra: Record<string, unknown> = {},
) {
  return {
    eval: true,
    execArgv: [],
    workerData: {
      location,
      port,
      loader: import.meta.resolve("tsx/esm/api"),
      native: new URL("./node-sqlite.ts", import.meta.url).href,
      admission: new URL("./sqlite-database-admission.ts", import.meta.url).href,
      schema: new URL("./sqlite-schema-facts.ts", import.meta.url).href,
      relay: new URL("./sqlite-worker-database-admission-relay.ts", import.meta.url).href,
      transaction: new URL("./sqlite-transaction.ts", import.meta.url).href,
      ...extra,
    },
    transferList: [port],
  };
}
