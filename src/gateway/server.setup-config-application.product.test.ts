import { expect } from "vitest";
import { definePluginReloadProductTest } from "./server.plugin-reload-product-fixture.test-support.js";

await definePluginReloadProductTest(
  {
    name: "reports saved, deferred and accepted Setup edits through a real Gateway",
    prefix: "setup-application-product-",
    testFile: "src/gateway/server.setup-config-application.product.test.ts",
    loadScenarios: async () => {
      await import("./server.setup-config-application.product.test-support.js");
    },
  },
  ({ code, output, report, binding }) => {
    const stages = [
      "fixture",
      "gateway-start",
      "gateway-ready",
      "reload-off-approval",
      "reload-off-replied",
      "reload-off-accepted",
      "hot-saved-inactive",
      "hybrid-applied",
      "startup-override",
      "model-tool-output-held",
      "setup-proposal",
      "setup-approval",
      "plugin-saved-waiting",
      "runtime-applied",
      "plugin-probed",
      "reload-switch-approval",
      "reload-switch-deferred",
      "reload-switch-accepted",
      "cleanup",
    ].filter((stage) => output.includes(`SETUP_PRODUCT_STAGE ${stage} `));
    const starts = Number(output.match(/^SETUP_PRODUCT_STARTS (\d+)$/m)?.[1] ?? 0);
    const summary = JSON.stringify({
      stages,
      starts,
      saved: stages.includes("hot-saved-inactive"),
      accepted: stages.includes("reload-off-accepted"),
      waiting: stages.includes("reload-switch-deferred"),
      caughtUp: stages.includes("hybrid-applied"),
      startupOverride: stages.includes("startup-override"),
    });
    process.stderr.write(`SETUP_PRODUCT_OUTCOME ${summary}\n`);
    expect(code, summary).toBe(0);
    expect(report.numPassedTests, summary).toBe(1);
    expect(report.numFailedTests, summary).toBe(0);
    binding.assertPath();
  },
);
