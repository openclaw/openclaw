import { expect, it } from "vitest";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it("explains the local pairing read when the Gateway is unreachable", async () => {
  const instance = await createOpenClawTestInstance({
    name: "devices-list-offline",
    reserveIdlePort: false,
    entrypoint: ["openclaw.mjs"],
  });
  try {
    const result = await instance.cli(["devices", "list", "--timeout", "2000"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "Could not reach the Gateway; using local pairing state.",
      "No device pairing entries.",
    ]);
    expect(result.stderr).toBe("");
  } finally {
    await instance.cleanup();
  }
});
