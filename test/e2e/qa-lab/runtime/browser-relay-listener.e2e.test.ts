import { expect, it } from "vitest";
import { createOpenClawTestInstance } from "../../../helpers/openclaw-test-instance.js";

it("pairs the authenticated running Gateway listener rather than its configured port", async () => {
  const instance = await createOpenClawTestInstance({
    name: "browser-relay-listener",
    config: {
      gateway: { port: 19001 },
      plugins: { enabled: true, allow: ["browser"], entries: { browser: { enabled: true } } },
      browser: { profiles: { chrome: { driver: "extension", cdpPort: 19099 } } },
    },
    env: {
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
    },
    startTimeoutMs: 120_000,
  });
  try {
    await instance.startGateway();
    const result = await instance.cli([
      "browser",
      "extension",
      "pair",
      "--gateway-url",
      instance.url,
      "--auth-version",
      "3",
      "--json",
    ]);
    expect(result.code, result.stderr).toBe(0);
    const value = JSON.parse(result.stdout);
    expect(new URL(value.pairingString).searchParams.get("listener")).toBe(
      `gateway:${instance.port}`,
    );
  } finally {
    await instance.cleanup();
  }
}, 180_000);
