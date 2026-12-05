import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as LaunchdRuntime from "../daemon/launchd-runtime.js";
import {
  readCorrespondingLaunchAgentCommand,
  readLoadedLaunchAgentState,
} from "../daemon/launchd-runtime.js";
import { describeCompatibleGatewayCli } from "./doctor-maintenance-gateway-cli.js";

vi.mock("../daemon/launchd-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof LaunchdRuntime>()),
  readLoadedLaunchAgentState: vi.fn(),
  readCorrespondingLaunchAgentCommand: vi.fn(),
}));

const originalArgv = process.argv;

describe("Doctor's newer-schema refusal on macOS", () => {
  let root: string;
  let stateDir: string;
  let programArguments: string[];

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-doctor-gateway-cli-")),
    );
    stateDir = path.join(root, "profile");
    const database = path.join(stateDir, "state", "openclaw.sqlite");
    await fs.mkdir(path.dirname(database), { recursive: true });
    {
      using db = new DatabaseSync(database);
      db.exec("PRAGMA user_version=42");
    }
    programArguments = [
      "/opt/gateway/bin/node",
      "--max-old-space-size=4096",
      "/opt/gateway/My Install/openclaw.mjs",
      "gateway",
      "run",
    ];
    // CLI entry has already moved root `--profile` into the env.
    process.argv = ["node", "openclaw.mjs", "--log-level", "debug", "doctor", "--fix", "--yes"];
    vi.stubEnv("OPENCLAW_HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    vi.stubEnv("OPENCLAW_PROFILE", "test-cli");
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH", undefined);
    vi.mocked(readLoadedLaunchAgentState).mockResolvedValue({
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
    vi.mocked(readCorrespondingLaunchAgentCommand).mockResolvedValue({
      programArguments,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
        OPENCLAW_PROFILE: "test-cli",
      },
    });
  });

  afterEach(async () => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    await fs.rm(root, { force: true, recursive: true });
  });

  it("names the running Gateway's CLI with the user's arguments", async () => {
    await expect(describeCompatibleGatewayCli(process.env)).resolves.toBe(
      "The local Gateway's CLI supports this database. Run: /opt/gateway/bin/node --max-old-space-size=4096 '/opt/gateway/My Install/openclaw.mjs' --profile test-cli --log-level debug doctor --fix --yes",
    );
  });

  it("names nothing when the Gateway uses another profile", async () => {
    vi.mocked(readCorrespondingLaunchAgentCommand).mockResolvedValue({
      programArguments,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
        OPENCLAW_PROFILE: "other-profile",
      },
    });
    await expect(describeCompatibleGatewayCli(process.env)).resolves.toBeUndefined();
  });

  it("names nothing when no Gateway LaunchAgent is loaded", async () => {
    vi.mocked(readLoadedLaunchAgentState).mockResolvedValue({
      installed: false,
      loadState: { status: "not-loaded" },
      running: false,
      env: {},
      command: null,
    });
    await expect(describeCompatibleGatewayCli(process.env)).resolves.toBeUndefined();
    expect(readCorrespondingLaunchAgentCommand).not.toHaveBeenCalled();
  });
});
