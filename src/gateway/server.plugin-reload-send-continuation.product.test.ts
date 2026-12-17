import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { DEFAULT_VITEST_TEST_TIMEOUT_MS } from "../../test/vitest/vitest.timeouts.js";
import {
  definePluginReloadProductTest,
  RELOAD_SEND_CONTINUATION_SCENARIOS,
} from "./server.plugin-reload-product-fixture.test-support.js";

const COLD_CHILD_STARTUP_AND_SHUTDOWN_MS = 120_000;

await definePluginReloadProductTest(
  {
    name: "runs all three real reload continuations in a prebound owned process",
    prefix: "reload-send-product-",
    testFile: "src/gateway/server.plugin-reload-send-continuation.product.test.ts",
    loadScenarios: async () => {
      process.stderr.write("RELOAD_PRODUCT_STAGE importing-scenarios\n");
      // The child has verified its private handoff. Load the cold first-turn
      // graph alongside scenario registration, not serially on the first send.
      await Promise.all([
        import("./server.plugin-reload-send-continuation.product.test-support.js"),
        import("./server-start.js"),
        import("./server-methods/chat-send-external-entry.js"),
      ]);
      process.stderr.write("RELOAD_PRODUCT_STAGE scenarios-imported\n");
    },
    relayOutput: true,
    timeoutMs:
      COLD_CHILD_STARTUP_AND_SHUTDOWN_MS +
      DEFAULT_VITEST_TEST_TIMEOUT_MS * RELOAD_SEND_CONTINUATION_SCENARIOS.length,
  },
  ({ code, output, report, binding, handoff, childPid }) => {
    expect(code, output + "\n" + JSON.stringify(report)).toBe(0);
    expect(report.numPassedTests, output).toBe(RELOAD_SEND_CONTINUATION_SCENARIOS.length);
    expect(report.numFailedTests, output).toBe(0);
    expect(
      report.testResults.flatMap((file) =>
        file.assertionResults.map((test) => ({ title: test.title, status: test.status })),
      ),
    ).toEqual(
      RELOAD_SEND_CONTINUATION_SCENARIOS.map((scenario) => ({
        title: "settles the original " + scenario + " after external reload without a model retry",
        status: "passed",
      })),
    );
    binding.assertPath();
    const proofs = RELOAD_SEND_CONTINUATION_SCENARIOS.map(
      (scenario) =>
        JSON.parse(
          fs.readFileSync(path.join(handoff, "reload-case-" + scenario + ".json"), "utf8"),
        ) as {
          scenario: string;
          pid: number;
          runtime: string;
          sendStarts: number;
          effects: number;
          wakes: number;
          databasePath: string;
        },
    );
    expect(
      proofs.map(({ scenario, sendStarts, effects, wakes, databasePath: observed }) => ({
        scenario,
        sendStarts,
        effects,
        wakes,
        databasePath: observed,
      })),
    ).toEqual(
      RELOAD_SEND_CONTINUATION_SCENARIOS.map((scenario) => ({
        scenario,
        sendStarts: 1,
        effects: scenario === "failed-reload" ? 0 : 1,
        wakes: 1,
        databasePath: binding.databasePath,
      })),
    );
    expect(new Set(proofs.map(({ pid }) => pid)).size).toBe(1);
    console.log("RELOAD_PRODUCT_CASES", JSON.stringify(proofs));
    console.log(
      "RELOAD_PRODUCT_CHILD",
      JSON.stringify({
        pid: childPid,
        processTreeJoined: true,
        cases: report.numPassedTests,
        databasePath: binding.databasePath,
      }),
    );
  },
);
