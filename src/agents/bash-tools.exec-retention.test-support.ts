import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { withExecRequestTurn } from "../infra/exec-request-context.js";
import { runWithSpawnBroker, startGatewaySpawnBroker } from "../process/spawn-broker/context.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { createProcessTool } from "./bash-tools.process.js";

const startedAt = performance.now();
const collect = globalThis.gc;
assert.ok(collect);
const directory = await mkdtemp(path.join(tmpdir(), "openclaw-exec-retention-"));
process.env.HOME = directory;
process.env.OPENCLAW_STATE_DIR = path.join(directory, "state");
process.env.OPENCLAW_SERVICE_MARKER = "";
const broker = await startGatewaySpawnBroker({
  onReady() {},
  onStartupFailure: (error) => assert.fail(error),
});
assert.ok(broker);
const scopeKey = "exec-retention";
const processTool = createProcessTool({ scopeKey });
let sessionId: string | undefined;
try {
  const storage = new AsyncLocalStorage<object>();
  async function start() {
    const turn = {};
    await storage.run(turn, async () => {
      const result = await withExecRequestTurn({ identity: {} }, () =>
        runWithSpawnBroker(broker, () =>
          createExecTool({
            config: {},
            cwd: directory,
            host: "sandbox",
            sandbox: {
              containerName: "exec-retention-fixture",
              workspaceDir: directory,
              containerWorkdir: directory,
              async buildExecSpec({ command }) {
                return {
                  argv: ["/bin/sh", "-c", command],
                  env: { PATH: "/usr/bin:/bin" },
                  cwd: directory,
                  stdinMode: "pipe-closed",
                };
              },
            },
            security: "full",
            ask: "off",
            allowBackground: true,
            notifyOnExit: false,
            scopeKey,
            preparedSubagentExecution: false,
            preparedStoreEnvironment: {},
          }).execute("start", {
            command: "while [ ! -f release ]; do sleep 0.05; done; printf complete",
            yieldMs: 1,
          }),
        ),
      );
      assert.equal(result.details.status, "running");
      if (result.details.status === "running") {
        sessionId = result.details.sessionId;
      }
    });
    return new WeakRef(turn);
  }

  const turn = await start();
  assert.ok(sessionId);
  const pollStatus = async (timeout: number) => {
    const { details } = await processTool.execute("poll", { action: "poll", sessionId, timeout });
    assert.ok(details && typeof details === "object" && "status" in details);
    return details.status;
  };
  assert.equal(await pollStatus(0), "running");
  for (let attempt = 0; attempt < 16; attempt++) {
    await setImmediate();
    collect();
    if (turn.deref() === undefined) {
      break;
    }
  }
  assert.equal(turn.deref(), undefined, "background exec retained its settled tool context");
  assert.equal(await pollStatus(0), "running");
  await writeFile(path.join(directory, "release"), "");
  let status = await pollStatus(5000);
  for (let attempt = 0; attempt < 2 && status === "running"; attempt++) {
    status = await pollStatus(5000);
  }
  assert.equal(status, "completed");
  const output = await processTool.execute("log", { action: "log", sessionId });
  assert.match(JSON.stringify(output.content), /complete/);
} finally {
  if (sessionId) {
    await processTool.execute("kill", { action: "kill", sessionId });
  }
  await broker.close();
  await rm(directory, { recursive: true, force: true });
}
assert.ok(
  performance.now() - startedAt < 20_000,
  "exec retention probe exceeded 20s after imports",
);
process.stdout.write("exec-retention-complete\n");
