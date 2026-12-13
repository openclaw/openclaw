import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  createPluginRegistryFixture,
  registerVirtualTestPlugin,
} from "../plugin-sdk/test-helpers/contracts-testkit.js";
import { setActivePluginRegistry } from "./runtime.js";

const gc = globalThis.gc;
assert.ok(gc, "The retention child requires --expose-gc");

const turnScope = new AsyncLocalStorage<object>();
const blocked = new Promise<void>(() => {});
let entered = 0;
let settled = 0;
const { config, registry } = createPluginRegistryFixture();
registerVirtualTestPlugin({
  registry,
  config,
  id: "stalled-observer",
  name: "Stalled observer",
  register(api) {
    api.agent.events.registerAgentEventSubscription({
      id: "settlement",
      streams: ["lifecycle"],
      phases: ["end"],
      payload: "metadata",
      async handle() {
        entered++;
        await blocked;
        settled++;
      },
    });
  },
});
setActivePluginRegistry(registry.registry);

const contexts = Array.from({ length: 50 }, (_, index) => {
  const context = {};
  turnScope.run(context, () => {
    emitAgentEvent({ runId: `turn-${index}`, stream: "lifecycle", data: { phase: "end" } });
  });
  return new WeakRef(context);
});
const control = new WeakRef({});
for (let pass = 0; pass < 8; pass++) {
  await setImmediate();
  gc();
}
assert.equal(control.deref(), undefined, "The GC control must be collected");
assert.equal(entered, 50);
assert.equal(settled, 0);
assert.equal(
  contexts.filter((context) => context.deref() !== undefined).length,
  0,
  "Pending plugin observers must release all completed turn contexts",
);
