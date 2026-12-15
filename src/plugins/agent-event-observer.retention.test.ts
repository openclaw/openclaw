import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runRetentionNodeScript } from "../../test/helpers/run-node-script.js";

it("releases 50 turn contexts while plugin event observers stay pending", async ({ signal }) => {
  const result = await runRetentionNodeScript(
    {
      currentModuleUrl: import.meta.url,
      sourceWorkerName: "agent-event-observer.retention.test-support",
      distWorkerPath: "plugins/agent-event-observer.retention.test-support.js",
    },
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), signal },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}, 30_000);
