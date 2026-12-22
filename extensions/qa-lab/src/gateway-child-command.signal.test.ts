import { expect, it } from "vitest";
import { runQaGatewayCliCommand } from "./gateway-child-command.js";
import { QaGatewayChildLifecycle } from "./gateway-child-lifecycle.js";

it.runIf(process.platform !== "win32")("reports the signal that terminated the CLI", async () => {
  const lifetime = new QaGatewayChildLifecycle();
  try {
    await expect(
      runQaGatewayCliCommand({
        lifetime,
        executablePath: process.execPath,
        argsPrefix: ["--eval", 'process.kill(process.pid, "SIGTERM")'],
        args: [],
        cwd: process.cwd(),
        env: process.env,
      }),
    ).rejects.toThrow("OpenClaw CLI terminated by signal SIGTERM");
  } finally {
    await expect(lifetime.stop()).resolves.toEqual({ process: "confirmed-stopped", errors: [] });
  }
});
