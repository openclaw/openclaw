import { once } from "node:events";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { installDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";

const selection = await resolveDatabaseEngineSelection({
  database: { engine: "postgres", postgres: { connection: process.env.CUTOVER_TEST_DSN! } },
});
installDatabaseEngineSelection(selection);
const lock = await acquireGatewayLock({
  env: process.env,
  allowInTests: true,
  port: 19483,
  listenerMode: "foreground",
  timeoutMs: 5000,
});
if (!lock || !process.send) {
  throw new Error("Gateway owner fixture not acquired");
}
let held = false;
try {
  const stop = once(process, "message");
  process.send("ready");
  held = (await stop)[0] === "release-and-hold";
} finally {
  await lock.release();
}
if (held) {
  const finished = once(process, "message");
  process.send("released");
  await finished;
}
process.disconnect?.();
