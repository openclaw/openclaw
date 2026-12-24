import assert from "node:assert/strict";
import { loadavg } from "node:os";
import { registerXWorkOriginGuidance } from "../../extensions/x/work-origin-api.ts";
import { createHookRunner } from "../../src/plugins/hooks.ts";
import { createEmptyPluginRegistry } from "../../src/plugins/registry-empty.ts";

const keys = [
  "agent:worker:dashboard:descendant",
  "agent:worker:subagent:helper",
  "agent:maintainer:dashboard:root",
];
const origin = {
  accountId: "default",
  postId: "501",
  postUrl: "https://x.com/example/status/501",
  authorHandle: "example",
  conversationId: "500",
  senderTier: "maintainer",
};

async function exercise(hold) {
  const calls = [];
  const errors = [];
  let running;
  const gate = Promise.withResolvers();
  const entries = new Map([[keys[2], origin]]);
  async function op(name) {
    calls.push(name);
    if (calls.length === hold) {
      await gate.promise;
    }
  }
  const store = {
    async lookup(key) {
      await op("origin");
      return entries.get(key);
    },
    async registerIfAbsent(key, value) {
      await op("write");
      assert.ok(!entries.has(key));
      entries.set(key, value);
    },
  };
  const runtime = {
    state: { openKeyedStore: () => store },
    config: { current: () => ({}) },
    agent: {
      session: {
        resolveStorePath: () => "/synthetic",
        async getSessionEntryAsync({ sessionKey }) {
          await op("session");
          return { createdVia: "spawn", spawnedBy: keys[keys.indexOf(sessionKey) + 1] };
        },
      },
    },
  };
  const registry = createEmptyPluginRegistry();
  registerXWorkOriginGuidance({
    runtime,
    on(hookName, handler) {
      registry.typedHooks.push({
        hookName,
        pluginId: "x",
        source: "fixture",
        handler(...args) {
          running = handler(...args);
          return running;
        },
      });
    },
  });
  const runner = createHookRunner(registry, {
    modifyingHookTimeoutMsByHook: { before_prompt_build: 20 },
    logger: { warn: (m) => errors.push(m), error: (m) => errors.push(m) },
  });
  const call = () =>
    runner.runBeforePromptBuild({ prompt: "test", messages: [] }, { sessionKey: keys[0] });
  const start = performance.now();
  const result = await call();
  const ms = performance.now() - start;
  if (hold) {
    assert.equal(result, undefined);
    assert.ok(
      errors.some((s) => s.includes("timed out after 20ms")),
      JSON.stringify(errors),
    );
    assert.equal(calls.length, hold);
    gate.resolve();
    await running.catch((error) => assert.match(error.message, /no longer active/));
    return { hold, ms, late: calls.slice(hold) };
  }
  assert.match(result.appendSystemContext, /X origin: @example/);
  assert.deepEqual(calls, ["origin", "session", "origin", "session", "origin", "write"]);
  calls.length = 0;
  assert.deepEqual(await call(), result);
  assert.deepEqual(calls, ["origin"]);
  return { hold, ms, late: [] };
}

console.log({ load: loadavg() });
await exercise(0);
const results = [];
for (const hold of [1, 2, 5]) {
  results.push(await exercise(hold));
}
console.log(JSON.stringify(results));
for (const result of results) {
  assert.deepEqual(result.late, []);
}
