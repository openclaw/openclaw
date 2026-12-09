import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import {
  awaitGateBeforeSettlement,
  withinTest,
  withTestTimeout,
} from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import { serviceChildHostTransportPrelude } from "../process/supervisor/adapters/child.service-lifecycle.test-support.js";
import { cronTestJob } from "./service.fixture-builders.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.platform === "linux")(
  "stops the cron command and its child when the host dies",
  async ({ signal }) => {
    const prelude = await serviceChildHostTransportPrelude(tempDirs.make("cron-command-owner-"));
    const receipts = await openFixtureReceiptChannel();
    const roles = ["parent", "child"];
    const fixture = `
    import { spawn } from "node:child_process";
    ${fixtureReceiptClientSource(receipts.endpoint)}
    const role = process.argv[1];
    if (role === "parent") spawn(process.execPath, [...process.execArgv, "child"], { stdio: "ignore" });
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
      await withTestTimeout(
        Promise.all(roles.map((role) => receipts.waitForExit(role))),
        5_000,
        "The cron command or its child survived host loss",
      );
    } finally {
      host.kill("SIGKILL");
      await receipts.close();
      await exited;
    }
  },
);
