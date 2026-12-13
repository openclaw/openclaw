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
    const operation = { index };
    registerTurnObjectOwner("reply_operation", operation, undefined, "chat");
    registerReplyTurnStore(operation, { operation });
    await runWithTurnObjectOwner(operation, () =>
      runWithTurnObjectCensus(
        "codex",
        "chat",
        { operation },
        async () => {
          registerTurnObject("turn_async_store", { index });
          registerTurnObject("session_manager", { index });
          registerTurnObject("prepared_tools", [{ index }]);
          registerTurnObject("host_capability_snapshot", { index });
          registerSessionPatchEntry({ index });
        },
        () => "ok",
      ),
    );
    settleTurnObjectOwner(operation, "ok");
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
