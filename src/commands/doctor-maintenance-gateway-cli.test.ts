import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as launchd from "../daemon/launchd-runtime.js";
import { describeCompatibleGatewayCli } from "./doctor-maintenance-gateway-cli.js";

// CLI entry has already moved root `--profile` into the env.
const argv = ["node", "openclaw.mjs", "--log-level", "debug", "doctor", "--fix", "--yes"];

describe("Doctor's newer-schema refusal on macOS", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let programArguments: string[];
  let serviceEnvironment: Record<string, string>;
  let loaded: MockInstance<typeof launchd.readLoadedLaunchAgentState>;
  let command: MockInstance<typeof launchd.readCorrespondingLaunchAgentCommand>;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-doctor-gateway-cli-")),
    );
    const stateDir = path.join(root, "profile");
    const database = path.join(stateDir, "state", "openclaw.sqlite");
    await fs.mkdir(path.dirname(database), { recursive: true });
    {
      using db = new DatabaseSync(database);
      db.exec("PRAGMA user_version=42");
    }
    env = {
      HOME: root,
      OPENCLAW_HOME: root,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
      OPENCLAW_PROFILE: "test-cli",
    };
    programArguments = [
      "/opt/gateway/bin/node",
      "--max-old-space-size=4096",
      "/opt/gateway/My Install/openclaw.mjs",
      "gateway",
      "run",
    ];
    serviceEnvironment = {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
      OPENCLAW_PROFILE: "test-cli",
    };
    loaded = vi.spyOn(launchd, "readLoadedLaunchAgentState").mockResolvedValue({
      installed: true,
      loadState: { status: "loaded" },
      running: true,
      env: {},
      command: null,
      launchAgent: {
        target: "gui/501/ai.openclaw.test-cli",
        sourcePath: path.join(root, "ai.openclaw.test-cli.plist"),
        program: programArguments[0]!,
        programArguments,
        environment: {},
      },
    });
    command = vi
      .spyOn(launchd, "readCorrespondingLaunchAgentCommand")
      .mockImplementation(async () => ({ programArguments, environment: serviceEnvironment }));
  });

  afterEach(async () => {
    loaded.mockRestore();
    command.mockRestore();
    await fs.rm(root, { force: true, recursive: true });
  });

  it("names the running Gateway's CLI with the user's arguments", async () => {
    await expect(describeCompatibleGatewayCli(env, argv)).resolves.toBe(
      "The local Gateway's CLI supports this database. Run: /opt/gateway/bin/node --max-old-space-size=4096 '/opt/gateway/My Install/openclaw.mjs' --profile test-cli --log-level debug doctor --fix --yes",
    );
  });

  it("names nothing when the Gateway uses another profile", async () => {
    serviceEnvironment.OPENCLAW_PROFILE = "other-profile";
    await expect(describeCompatibleGatewayCli(env, argv)).resolves.toBeUndefined();
  });

  it("names nothing when no Gateway LaunchAgent is loaded", async () => {
    loaded.mockResolvedValue({
      installed: false,
      loadState: { status: "not-loaded" },
      running: false,
      env: {},
      command: null,
    });
    await expect(describeCompatibleGatewayCli(env, argv)).resolves.toBeUndefined();
    expect(command).not.toHaveBeenCalled();
  });
});
