import assert from "node:assert/strict";
import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { withPostgresConnection } from "./postgres-store-metadata.js";
import type { DatabaseEngineInput } from "./types.js";

const channel = parentPort;
assert(channel);
const input: { postgres: NonNullable<DatabaseEngineInput>; gate: SharedArrayBuffer; id: 1 | 2 } =
  workerData;
const gate = new Int32Array(input.gate);
await withPostgresConnection(input.postgres, async (client) => {
  if (input.id === 2) {
    channel.postMessage("ready", []);
    await once(channel, "message");
  }
  await client.query(`INSERT INTO "${input.postgres.schemaPrefix}_receipts".items VALUES ($1)`, [
    input.id,
  ]);
  if (input.id === 2) {
    await client.end();
  } else {
    client.once("drain", () => {
      channel.postMessage("sampled", []);
      if (Atomics.wait(gate, 0, 0, 30000) === "timed-out") {
        throw new Error("Receipt publisher was not released");
      }
    });
  }
});
channel.postMessage({ committed: input.id }, []);
