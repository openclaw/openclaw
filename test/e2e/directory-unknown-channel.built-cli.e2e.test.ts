import path from "node:path";
import { expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it("names the unknown directory channel and points to channel discovery", async () => {
  const instance = await createOpenClawTestInstance({ name: "directory-unknown-channel" });
  try {
    const result = await runCliProcessChild({
      nodeArgs: [
        path.resolve("openclaw.mjs"),
        "directory",
        "self",
        "--channel",
        "misspelled-chat",
        "--json",
      ],
      cwd: instance.homeDir,
      env: { ...instance.state.envVars, PATH: path.dirname(process.execPath), NO_COLOR: "1" },
    });
    expect(result.code, result.stderr).toBe(1);
    const message = expect.stringMatching(/misspelled-chat.*openclaw channels list --all/);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { type: "cli_error", message },
    });
    expect(result.stderr).toEqual(message);
  } finally {
    await instance.cleanup();
  }
});
