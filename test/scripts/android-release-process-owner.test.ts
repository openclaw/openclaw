import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { createNodeEvalArgs, resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const gateway = `
  import { createServer } from "node:http";
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  createServer((request, response) => {
    response.end(JSON.stringify(request.url === "/startupz" ? { ok: true, status: "started" } : { ready: true }));
  }).listen(port, "127.0.0.1");
`;

// Sealed entrypoints are process-global. Exercise source tooling outside Vitest's worker bindings.
const driver = `
  import assert from "node:assert/strict";
  import { prepareAndroidGatewayProcessOwner } from "./scripts/lib/android-release-process-owner.ts";
  import { createOpenClawTestInstance } from "./test/helpers/openclaw-test-instance.ts";
  import { runQaGatewayFixture } from "./test/helpers/qa-gateway-cleanup.ts";
  await prepareAndroidGatewayProcessOwner(process.cwd(), process.argv[1]);
  const instance = await createOpenClawTestInstance({
    name: "android-owner",
    startTimeoutMs: 10_000,
    entrypoint: ["--input-type=module", "--eval", ${JSON.stringify(gateway)}, "--"],
  });
  await runQaGatewayFixture(async () => {
    await instance.startGateway();
    assert.equal(instance.readiness.at(-1)?.outcome, "ready");
  }, () => instance.cleanup());
  assert.equal(instance.child, undefined);
  console.log("gateway retired");
`;

it.runIf(process.platform === "linux")(
  "starts and retires a Gateway through the Android sealed process owner",
  async () => {
    const { stdout } = await promisify(execFile)(
      resolveTestNodeExecPath(),
      [
        ...createNodeEvalArgs(driver, { imports: ["./scripts/tsx.mjs"] }),
        dirs.make("android-owner-"),
      ],
      { cwd: fileURLToPath(new URL("../../", import.meta.url)), timeout: 25_000 },
    );
    expect(stdout).toContain("gateway retired");
  },
  30_000,
);
