import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { DEFAULT_VITEST_TEST_TIMEOUT_MS } from "../../test/vitest/vitest.timeouts.js";
import { definePluginReloadProductTest } from "./server.plugin-reload-product-fixture.test-support.js";

const SCENARIOS = ["allowed", "revoked"] as const;
const COLD_CHILD_STARTUP_AND_SHUTDOWN_MS = 120_000;

await definePluginReloadProductTest(
  {
    name: "runs Bob's allowed and revoked retained sends in a prebound owned process",
    prefix: "reload-send-revocation-",
    testFile: "src/gateway/server.plugin-reload-send-revocation.product.test.ts",
    loadScenarios: () => import("./server.plugin-reload-send-revocation.product.test-support.js"),
    relayOutput: true,
    timeoutMs:
      COLD_CHILD_STARTUP_AND_SHUTDOWN_MS + DEFAULT_VITEST_TEST_TIMEOUT_MS * SCENARIOS.length,
  },
  ({ code, output, report, binding, handoff, childPid }) => {
    expect(code, output + "\n" + JSON.stringify(report)).toBe(0);
    expect(report.numPassedTests, output).toBe(SCENARIOS.length);
    expect(report.numFailedTests, output).toBe(0);
    expect(
      report.testResults.flatMap((file) =>
        file.assertionResults.map((test) => ({ title: test.title, status: test.status })),
      ),
    ).toEqual(
      SCENARIOS.map((scenario) => ({
        title:
          "settles Bob's selected retained send when Bob is " +
          scenario +
          " before replay admission",
        status: "passed",
      })),
    );
    binding.assertPath();
    const proofs = SCENARIOS.map(
      (scenario) =>
        JSON.parse(
          fs.readFileSync(path.join(handoff, "revocation-case-" + scenario + ".json"), "utf8"),
        ) as {
          scenario: string;
          pid: number;
          runtime: string;
          sendStarts: number;
          effects: number;
          wakes: number;
          notices: number;
          messageRequests: number;
          barrierFired: number;
          revocation?: { method: string; bobRefused: boolean };
          databasePath: string;
        },
    );
    expect(
      proofs.map(
        ({
          scenario,
          sendStarts,
          effects,
          wakes,
          notices,
          barrierFired,
          databasePath: observed,
        }) => ({
          scenario,
          sendStarts,
          effects,
          wakes,
          notices,
          barrierFired,
          databasePath: observed,
        }),
      ),
    ).toEqual(
      SCENARIOS.map((scenario) => ({
        scenario,
        sendStarts: 1,
        effects: scenario === "revoked" ? 0 : 1,
        wakes: scenario === "revoked" ? 0 : 1,
        notices: scenario === "revoked" ? 1 : 0,
        barrierFired: 1,
        databasePath: binding.databasePath,
      })),
    );
    // Refusal comes before the send: the revoked replay never reaches the target model.
    expect(proofs[1]?.messageRequests).toBe(0);
    expect(proofs[1]?.revocation?.bobRefused).toBe(true);
    console.log("RELOAD_REVOCATION_CASES", JSON.stringify(proofs));
    console.log(
      "RELOAD_REVOCATION_CHILD",
      JSON.stringify({
        pid: childPid,
        processTreeJoined: true,
        cases: report.numPassedTests,
        databasePath: binding.databasePath,
      }),
    );
  },
);
