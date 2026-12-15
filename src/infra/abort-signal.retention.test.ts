import { expect, it } from "vitest";
import { execNodeEvalSync } from "../test-utils/node-process.js";

it("releases the aborting closure while its signal retains the abort reason", () => {
  const output = execNodeEvalSync(
    `import assert from "node:assert/strict";
     import { expectCollected } from ${JSON.stringify(new URL("../test-utils/retention.ts", import.meta.url).href)};
     import { createAbortError } from ${JSON.stringify(new URL("./abort-signal.ts", import.meta.url).href)};
     class AttemptState { messages = ["synthetic"]; }
     const retained = (() => {
       const state = new AttemptState();
       const controller = new AbortController();
       (function stopAttempt() {
         void state.messages.length;
         controller.abort(createAbortError("attempt stopped"));
       })();
       return { signal: controller.signal, state: new WeakRef(state) };
     })();
     await expectCollected(retained.state);
     assert.equal(retained.signal.reason.name, "AbortError");
     assert.equal(retained.signal.reason.message, "attempt stopped");
     console.log("Closure released; reason retained");`,
    { imports: ["./scripts/tsx.mjs"], execArgv: ["--expose-gc"], timeout: 20_000 },
  );
  expect(output).toContain("Closure released; reason retained");
});
