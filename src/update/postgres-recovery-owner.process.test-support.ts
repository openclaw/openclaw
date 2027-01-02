import { once } from "node:events";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { installDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";

const selection = await resolveDatabaseEngineSelection({
  database: { engine: "postgres", postgres: { connection: process.env.CUTOVER_TEST_DSN! } },
});
installDatabaseEngineSelection(selection);
const lock = await acquireGatewayLock({
  env: process.env,
  allowInTests: true,
  port: 19483,
  listenerMode: "foreground",
  timeoutMs: 5000,
});
if (!lock || !process.send) {
  throw new Error("Gateway owner fixture not acquired");
}
const agents = process.argv.includes("open-agents");
await using prepared = new AsyncDisposableStack();
if (agents) {
  const { captureOpenClawAgentDatabaseExecution, prepareOpenClawAgentDatabaseExecution } =
    await import("../state/openclaw-agent-execution.js");
  for (const agentId of ["main", "second"]) {
    await lock.run(async () => {
      const opts = { agentId, env: process.env };
      const execution = captureOpenClawAgentDatabaseExecution(opts);
      prepared.defer(() => execution.release());
      await prepareOpenClawAgentDatabaseExecution(opts, lock.assertCurrent);
      if (agentId === "main" && process.argv.includes("second-writer")) {
        const { runOpenClawAgentWorkerWrite } =
          await import("../state/openclaw-agent-write-admission.js");
        const { createSessionWorkerExecutionSource } =
          await import("../config/sessions/session-worker-execution-source.js");
        await runOpenClawAgentWorkerWrite(
          { ...opts, admissionScope: { chatKeys: ["second-session"], postgresWriter: 1 } },
          () =>
            execution.prepare(
              createSessionWorkerExecutionSource(lock.assertCurrent, "Gateway owner lost"),
            ),
        );
      }
    });
  }
}
let held = false;
try {
  const stop = once(process, "message");
  process.send("ready");
  held = (await stop)[0] === "release-and-hold";
} finally {
  await prepared.disposeAsync();
  if (agents) {
    const { closeOpenClawAgentDatabasesAsync } =
      await import("../state/openclaw-agent-db-lifecycle.js");
    await closeOpenClawAgentDatabasesAsync();
  }
  await lock.release();
}
if (held) {
  const finished = once(process, "message");
  process.send("released");
  await finished;
}
process.disconnect?.();
