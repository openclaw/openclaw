import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { waitForFile } from "./helpers/process-wait.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const probe = `
  import { existsSync, renameSync, writeFileSync } from "node:fs";
  import { cachedDataVersionTag, setFlagsFromString } from "node:v8";
  import { isMainThread } from "node:worker_threads";
  if (isMainThread) {
    const request = process.env.OPENCLAW_TEST_GC_PROBE;
    const timer = setInterval(() => {
      if (!existsSync(request)) return;
      clearInterval(timer);
      const before = cachedDataVersionTag();
      setFlagsFromString("--external-memory-accounted-in-global-limit");
      const wasEnabled = cachedDataVersionTag() === before;
      if (!wasEnabled) setFlagsFromString("--no-external-memory-accounted-in-global-limit");
      writeFileSync(request + ".tmp", wasEnabled ? "enabled" : "disabled");
      renameSync(request + ".tmp", request + ".result");
    }, 10).unref();
  }
`;

it.skipIf(Boolean(process.versions.bun) || !/^(?:13|14)\.6\./u.test(process.versions.v8))(
  "serves with global external-memory accounting enabled by default",
  { timeout: 120_000 },
  async ({ signal }) => {
    const instance = await createOpenClawTestInstance({
      name: "gateway-external-memory",
      signal,
      gatewayCommandPrefix: [
        process.execPath,
        "--import",
        `data:text/javascript,${encodeURIComponent(probe)}`,
      ],
      config: { plugins: { enabled: false } },
      env: { NODE_OPTIONS: "", NODE_DISABLE_COMPILE_CACHE: "1" },
    });
    await runQaGatewayFixture(async () => {
      const request = path.join(instance.homeDir, "gc-probe");
      instance.env.OPENCLAW_TEST_GC_PROBE = request;
      await instance.startGateway();
      await writeFile(request, "probe");
      const result = request + ".result";
      await waitForFile(result, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
      expect(await readFile(result, "utf8")).toBe("enabled");
    }, instance.cleanup);
  },
);
