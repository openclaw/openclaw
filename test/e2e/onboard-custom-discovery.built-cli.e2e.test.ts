import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { acquireTestPortBlock, reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("explains an unreachable custom model endpoint and lets onboarding retry", async () => {
  const home = tempDirs.make("openclaw-onboard-discovery-");
  const entry = path.resolve("openclaw.mjs");
  const configPath = path.join(home, "openclaw.json");
  const claim = await acquireTestPortBlock({ offsets: [0, 1] });
  try {
    const config = JSON.stringify({ gateway: { mode: "local", port: claim.port + 1 } });
    await fs.writeFile(configPath, config);
    const runOnboard = () =>
      runCliProcessChild({
        nodeArgs: [
          entry,
          "onboard",
          "--non-interactive",
          "--accept-risk",
          "--skip-daemon",
          "--skip-health",
          "--skip-bootstrap",
          "--auth-choice",
          "custom-api-key",
          "--custom-no-auth",
          "--custom-base-url",
          `http://127.0.0.1:${claim.port}/v1`,
          "--custom-provider-id",
          "fixture",
          "--json",
        ],
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          OPENCLAW_HOME: home,
          OPENCLAW_STATE_DIR: path.join(home, "state"),
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_NO_RESPAWN: "1",
          NODE_DISABLE_COMPILE_CACHE: "1",
          NO_COLOR: "1",
        },
      });

    const failed = await runOnboard();
    expect(failed.code, failed.stderr).toBe(1);
    const diagnosis = "Could not reach the custom provider to discover models.";
    expect(JSON.parse(failed.stdout)).toMatchObject({
      ok: false,
      error: { type: "cli_error", message: expect.stringContaining(diagnosis) },
    });
    expect(failed.stderr).toContain(diagnosis);
    expect(failed.stderr).toContain(
      "Check that the server is running and --custom-base-url is correct",
    );
    expect(await fs.readFile(configPath, "utf8")).toBe(config);

    const endpoint = await reserveTestPortListener({
      port: claim,
      offsets: [0, 1],
      createListener: () =>
        createServer((req, res) => {
          if (req.method !== "GET" || req.url !== "/v1/models") {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
        }),
    });
    try {
      const recovered = await runOnboard();
      expect(recovered.code, recovered.stderr).toBe(0);
      expect(JSON.parse(recovered.stdout)).toMatchObject({ ok: true, mode: "local" });
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toMatchObject({
        agents: { defaults: { model: { primary: "fixture/fixture-model" } } },
      });
    } finally {
      await endpoint.releaseListener();
    }
  } finally {
    await claim.release();
  }
});
