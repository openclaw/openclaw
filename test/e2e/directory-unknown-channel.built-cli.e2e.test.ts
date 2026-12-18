import path from "node:path";
import { expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { createOpenClawTestInstance } from "../helpers/openclaw-test-instance.js";

it("recovers an unknown directory channel using the ID from the advised inventory", async () => {
  const instance = await createOpenClawTestInstance({
    name: "directory-unknown-channel",
    config: {
      plugins: { allow: ["googlechat"], entries: { googlechat: { enabled: true } } },
      channels: { googlechat: { groups: { "spaces/directory-proof": {} } } },
    },
  });
  try {
    const cli = (args: string[]) =>
      runCliProcessChild({
        nodeArgs: [path.resolve("openclaw.mjs"), ...args],
        cwd: instance.homeDir,
        env: { ...instance.state.envVars, PATH: path.dirname(process.execPath), NO_COLOR: "1" },
      });
    const groups = (channel: string) =>
      cli(["directory", "groups", "list", "--channel", channel, "--json"]);
    const rejected = await groups("misspelled-chat");
    expect(rejected.code, rejected.stderr).toBe(1);
    const failure = JSON.parse(rejected.stdout);
    expect(failure).toMatchObject({
      ok: false,
      error: { type: "cli_error", message: expect.stringContaining("misspelled-chat") },
    });
    const message: string = failure.error.message;
    expect(rejected.stderr.trim()).toBe(message);

    const advice = /`openclaw (channels list --all(?: --json)?)`/.exec(message)?.[1];
    if (!advice) {
      throw new Error(`Missing channel inventory command in: ${message}`);
    }
    const inventory = await cli(advice.split(" "));
    expect(inventory.code, inventory.stderr).toBe(0);
    const { chat }: { chat: Record<string, { label: string }> } = JSON.parse(inventory.stdout);
    const id = Object.keys(chat).find((key) => chat[key]?.label === "Google Chat");
    if (!id) {
      throw new Error("Inventory did not identify the Google Chat channel");
    }
    const retry = await groups(id);
    expect(retry.code, retry.stderr).toBe(0);
    expect(JSON.parse(retry.stdout)).toEqual([{ kind: "group", id: "spaces/directory-proof" }]);
  } finally {
    await instance.cleanup();
  }
});
