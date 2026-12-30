import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import { serviceChildHostTransportPrelude } from "../process/supervisor/adapters/child.service-lifecycle.test-support.js";
import { cronTestJob } from "./service.fixture-builders.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.platform === "linux").for([
  ["stops the cron command and its child when the host dies", true],
  ["stops the original payload group on host loss without a native owner", false],
] as const)("%s", async ([, native], { signal }) => {
  const prelude = await serviceChildHostTransportPrelude(tempDirs.make("cron-command-owner-"));
  const receipts = await openFixtureReceiptChannel();
  const roles = ["parent", "child"];
  const fixture = `
    import { spawn } from "node:child_process";
    ${fixtureReceiptClientSource(receipts.endpoint)}
    const role = process.argv[1];
    if (role === "parent") spawn(process.execPath, [...process.execArgv, "child"], { detached: ${native}, stdio: "ignore" });
    sendReceipt(role, "ready");
    await awaitRelease(role, "finish");
  `;
  const job = cronTestJob({
    id: "host-loss",
    payload: {
      kind: "command",
      argv: [process.execPath, "--input-type=module", "-e", fixture, "parent"],
    },
  });
  const runner = new URL("./command-runner.ts", import.meta.url);
  const host = spawn(
    process.execPath,
    [
      ...resolveRuntimeWorkerArgv(runner).slice(0, -1),
      "--input-type=module",
      "-e",
      `${prelude}
         ${native ? "" : "globalThis.WORKER_DEPLOY_BUILD = true;"}
         const { runCronCommandJob } = await import(${JSON.stringify(runner.href)});
         const result = await runCronCommandJob({ job: ${JSON.stringify(job)} });
         if (result.error) throw new Error(result.error);`,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const exited = once(host, "exit");
  try {
    const ready = Promise.all(roles.map((role) => receipts.waitFor(role, "ready")));
    await withinTest(
      awaitGateBeforeSettlement(ready, exited, "Cron host exited before both processes started"),
      signal,
    );
    host.kill("SIGKILL");
    expect((await exited)[1]).toBe("SIGKILL");
    await withinTest(Promise.all(roles.map((role) => receipts.waitForExit(role))), signal);
  } finally {
    host.kill("SIGKILL");
    await receipts.close();
    await exited;
  }
});
