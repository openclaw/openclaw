import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it("reports why Gateway configuration could not be read and recovers with the correct token", async () => {
  const instance = await createOpenClawTestInstance({
    name: "status-projection-error",
    entrypoint: ["openclaw.mjs"],
    config: { plugins: { enabled: false } },
  });
  try {
    await instance.startGateway();
    const clientConfig = path.join(instance.homeDir, "client.json");
    await fs.writeFile(
      clientConfig,
      JSON.stringify({
        gateway: {
          mode: "local",
          port: instance.port,
          auth: { mode: "token", token: "wrong-token" },
        },
      }),
    );
    instance.env.OPENCLAW_CONFIG_PATH = clientConfig;
    const denied = await instance.cli(["status", "--json"]);
    expect(denied.code, denied.stderr).toBe(0);
    expect(JSON.parse(denied.stdout)).toMatchObject({
      collection: {
        notCollected: expect.arrayContaining([
          expect.objectContaining({
            fields: expect.arrayContaining(["agents.defaultId"]),
            reason: expect.stringMatching(/token mismatch/i),
          }),
        ]),
      },
    });

    instance.env.OPENCLAW_CONFIG_PATH = instance.configPath;
    const recovered = await instance.cli(["status", "--json"]);
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({ agents: { defaultId: "main" } });
  } finally {
    await instance.cleanup();
  }
}, 120_000);
