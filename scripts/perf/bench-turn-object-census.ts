import { setImmediate } from "node:timers/promises";
import {
  enableTurnObjectCensus,
  readTurnObjectCensus,
  registerReplyTurnStore,
  registerSessionPatchEntry,
  registerTurnObject,
  registerTurnObjectOwner,
  runWithTurnObjectCensus,
  runWithTurnObjectOwner,
  settleTurnObjectOwner,
} from "../../src/infra/turn-object-census.js";

const enabled = process.argv.includes("--enabled");
if (enabled) {
  enableTurnObjectCensus();
}

async function run(count: number) {
  const cpu = process.cpuUsage();
  const start = performance.now();
  for (let index = 0; index < count; index++) {
    const outer = { index };
    registerTurnObjectOwner("reply_operation", outer, undefined, "chat");
    registerReplyTurnStore(outer, { outer });
    registerReplyTurnStore(outer, { outer });
    const operation = { index };
    registerTurnObjectOwner("reply_operation", operation, undefined, "chat");
    registerReplyTurnStore(operation, { operation });
    registerReplyTurnStore(operation, { operation });
    await runWithTurnObjectOwner(operation, () =>
      runWithTurnObjectCensus(
        "embedded",
        "chat",
        { operation },
        async () => {
          registerTurnObject("session_manager", { index });
          registerTurnObject("prepared_tools", [{ index }]);
          for (let store = 0; store < 4; store++) {
            registerTurnObject("turn_async_store", { index, store });
          }
          for (let patch = 0; patch < 6; patch++) {
            registerSessionPatchEntry({ index, patch });
          }
        },
        () => "ok",
      ),
    );
    settleTurnObjectOwner(operation, "ok");
    settleTurnObjectOwner(outer, "ok");
  }
  const elapsed = performance.now() - start;
  const usage = process.cpuUsage(cpu);
  return { wallUs: (elapsed * 1000) / count, cpuUs: (usage.user + usage.system) / count };
}

const cold = await run(1);
await run(5_000);
await setImmediate();
globalThis.gc?.();
await setImmediate();
const turns = 20_000;
const warm = await run(turns);
const drainStart = process.cpuUsage();
await setImmediate();
globalThis.gc?.();
await setImmediate();
const drain = process.cpuUsage(drainStart);
const rows = readTurnObjectCensus();
console.log(
  JSON.stringify({
    enabled,
    cold,
    warm,
    drainCpuUs: (drain.user + drain.system) / turns,
    created: rows.reduce((n, row) => n + row.created, 0),
    live: rows.reduce((n, row) => n + row.live, 0),
  }),
);
