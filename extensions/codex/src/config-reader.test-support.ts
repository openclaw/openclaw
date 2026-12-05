import { aroundEach } from "vitest";
import { createOwnedInstance } from "../../../src/plugins/plugin-instance.test-support.js";

/** These suites invoke callbacks directly rather than through the plugin registry. */
export function useCodexInvocationScope() {
  aroundEach(async (runTest) => {
    const { instance } = createOwnedInstance("codex", "bundled");
    try {
      await instance.run(runTest);
    } finally {
      await instance.dispose();
    }
  });
}
