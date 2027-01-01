import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const [runtimeUrl] = process.argv.slice(2);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    assert.notEqual(
      specifier,
      "agentprofiles",
      `Worker startup must consume resolved Gateway presentation (${context.parentURL})`,
    );
    return nextResolve(specifier, context);
  },
});
try {
  const { loadWorkerTurnRuntime } = await import(runtimeUrl);
  await loadWorkerTurnRuntime();
  console.log(JSON.stringify({ mode: "prepared", passed: true }));
} finally {
  hooks.deregister();
}
