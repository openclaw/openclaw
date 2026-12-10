import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { definePluginReloadProductTest } from "./server.plugin-reload-product-fixture.test-support.js";

const scenarios = ["resume", "followup", "failed-reload"] as const;
const childTestNameFor = (scenario: (typeof scenarios)[number]) =>
  "settles the original " + scenario + " after external reload without a model retry";

await definePluginReloadProductTest(
  {
    name: "runs a real reload continuation in a prebound owned process",
    prefix: "reload-send-product-",
    testFile: "src/gateway/server.plugin-reload-send-continuation.product.test.ts",
    isolatedTestNames: scenarios.map(childTestNameFor),
    loadScenarios: async () => {
      process.stderr.write("RELOAD_PRODUCT_STAGE importing-scenarios\n");
      await import("./server.plugin-reload-send-continuation.product.test-support.js");
      process.stderr.write("RELOAD_PRODUCT_STAGE scenarios-imported\n");
    },
    relayOutput: true,
  },
  ({ code, output, report, binding, handoff, childPid, childTestName }) => {
    expect(code, output + "\n" + JSON.stringify(report)).toBe(0);
    expect(report.numPassedTests, output).toBe(1);
    expect(report.numFailedTests, output).toBe(0);
    expect(
      report.testResults.flatMap((file) =>
        file.assertionResults.filter((test) => test.status === "passed").map((test) => test.title),
      ),
    ).toEqual([childTestName]);
    const scenario = scenarios.find((candidate) => childTestNameFor(candidate) === childTestName);
    assert(scenario);
    binding.assertPath();
    const proof = JSON.parse(
      fs.readFileSync(path.join(handoff, "reload-case-" + scenario + ".json"), "utf8"),
    ) as unknown;
    expect(proof).toMatchObject({
      scenario,
      sendStarts: 1,
      effects: scenario === "failed-reload" ? 0 : 1,
      wakes: 1,
      databasePath: binding.databasePath,
    });
    console.log("RELOAD_PRODUCT_CASES", JSON.stringify([proof]));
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
