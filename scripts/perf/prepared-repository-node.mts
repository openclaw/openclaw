// Fresh node owner for prepared-repository-startup's snapshot measurement.
import { NodeWorkerWorkspaceRuntime } from "../../src/node-host/node-worker-workspace.js";
import { getProcessSupervisor } from "../../src/process/supervisor/index.js";
import { closeOpenClawStateDatabaseAsync } from "../../src/state/openclaw-state-db.js";

const runtime = new NodeWorkerWorkspaceRuntime({
  env: process.env,
  ephemeral: true,
  filesystemIsolation: process.platform === "linux",
});
process.on("message", (message: { id: number; method: string; args: unknown[] }) => {
  void (async () => {
    try {
      let value: unknown;
      if (message.method === "close") {
        await runtime.quiescence.close();
        await runtime.processes.close();
        await closeOpenClawStateDatabaseAsync();
      } else if (message.method === "prepare") {
        value = await runtime.prepare(...(message.args as Parameters<typeof runtime.prepare>));
      } else if (message.method === "exec") {
        value = await runtime.exec(...(message.args as Parameters<typeof runtime.exec>));
      } else if (message.method === "launch") {
        const run = await getProcessSupervisor().spawn({
          mode: "child",
          argv: [process.execPath, "-e", ""],
        });
        await run.wait();
        await run.waitForExtinction?.();
      } else if (message.method === "inspect") {
        // Exercise the Linux node's bootstrap/idle service reads on either host OS.
        const platform = process.platform;
        Object.defineProperty(process, "platform", { value: "linux" });
        try {
          const { inspectCliGatewayServiceInstallation } =
            await import("../../src/cli/run-main-service-installation.js");
          await inspectCliGatewayServiceInstallation(process.env);
        } finally {
          Object.defineProperty(process, "platform", { value: platform });
        }
      } else {
        throw new Error("Unknown benchmark node operation");
      }
      process.send!({ id: message.id, value });
      if (message.method === "close") {
        process.disconnect!();
      }
    } catch (error) {
      process.send!({ id: message.id, error: String(error) });
    }
  })();
});
