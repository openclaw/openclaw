import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readValidSetupConfigFile } from "./setup.shared.js";

it("keeps the selected profile in the repair command for an invalid config", async () => {
  await withOpenClawTestState(
    { label: "setup-invalid-config", env: { OPENCLAW_PROFILE: "work" } },
    async (state) => {
      await fs.writeFile(state.configPath, '{"gateway":{"port":"x"}}');
      await expect(readValidSetupConfigFile()).rejects.toThrow(
        "Run `openclaw --profile work doctor --fix` to apply supported repairs.",
      );
    },
  );
});
