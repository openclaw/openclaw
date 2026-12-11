import { parentPort, workerData } from "node:worker_threads";

const { register } = await import(workerData.sourceLoaderUrl);
register();
const { assertPersistedStateDatabaseAccessAllowed } =
  await import("./gateway-state-owner-record.ts");
parentPort.on("message", ({ databasePath, ownerPath }) => {
  try {
    assertPersistedStateDatabaseAccessAllowed({
      databasePath,
      ownerPath,
      assertMaintenance: () => {
        throw new Error("worker borrowed the host's maintenance authority");
      },
    });
    parentPort.postMessage({ allowed: true }, []);
  } catch (error) {
    parentPort.postMessage(
      { allowed: false, message: error instanceof Error ? error.message : String(error) },
      [],
    );
  }
});
