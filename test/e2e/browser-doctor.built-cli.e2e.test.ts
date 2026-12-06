import { expect, it } from "vitest";
import { acquireTestPortBlock } from "../../src/test-utils/port-claims.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it("explains why a stopped managed browser cannot start", async ({ onTestFinished }) => {
  const { port, release } = await acquireTestPortBlock({ offsets: [0, 1, 16, 17, 18] });
  onTestFinished(release);
  const missingExecutable = "missing-test-chromium";
  const instance = await createOpenClawTestInstance({
    name: "browser-doctor-built-cli",
    port,
    entrypoint: ["openclaw.mjs"],
    env: {
      OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: undefined,
      OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      VITEST: undefined,
    },
    config: {
      gateway: { mode: "local", bind: "loopback" },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      plugins: { allow: ["browser"], entries: { browser: { enabled: true } } },
      browser: {
        enabled: true,
        executablePath: `~/${missingExecutable}`,
        // Keep all default profile names on task-owned ports, with no host-profile or relay access.
        profiles: {
          openclaw: { cdpPort: port + 16 },
          user: { cdpPort: port + 17 },
          chrome: { cdpPort: port + 18 },
        },
      },
    },
  });
  onTestFinished(() => instance.cleanup());
  await instance.startGateway();

  const result = await instance.cli(["browser", "--json", "doctor"]);

  expect(result).toMatchObject({ code: 1, signal: null, stderr: "" });
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    checks: expect.arrayContaining([
      expect.objectContaining({ name: "gateway", ok: true }),
      expect.objectContaining({
        name: "browser",
        ok: false,
        detail: expect.stringMatching(
          /browser\.executablePath not found: .*missing-test-chromium/u,
        ),
      }),
    ]),
    status: { profile: "openclaw", enabled: true, running: false, pid: null },
  });
  expect(result.stdout).not.toContain("run `openclaw browser start`");
});
