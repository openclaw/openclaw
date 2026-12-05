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
import { refuseNewerDoctorDatabaseWithGatewayCli } from "./run-main-doctor-gateway-cli.js";

vi.mock("../daemon/launchd-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof LaunchdRuntime>()),
  readLoadedLaunchAgentState: vi.fn(),
  readCorrespondingLaunchAgentCommand: vi.fn(),
}));

describe("doctor --fix on a state database newer than this CLI", () => {
  let root: string;
  let stateDir: string;
  let database: string;
  let before: Buffer;
  let programArguments: string[];

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-doctor-gateway-cli-")),
    );
    stateDir = path.join(root, "profile");
    database = path.join(stateDir, "state", "openclaw.sqlite");
    await fs.mkdir(path.dirname(database), { recursive: true });
    {
      using db = new DatabaseSync(database);
      db.exec("PRAGMA user_version=999");
    }
    before = await fs.readFile(database);
    programArguments = [
      "/opt/gateway/bin/node",
      "--max-old-space-size=4096",
      "/opt/gateway/My Install/openclaw.mjs",
      "gateway",
      "run",
    ];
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
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    await fs.rm(root, { force: true, recursive: true });
  });

  const run = () =>
    refuseNewerDoctorDatabaseWithGatewayCli([
      "node",
      "openclaw.mjs",
      "--log-level",
      "debug",
      "doctor",
      "--fix",
      "--yes",
    ]);

  it("names the running Gateway's CLI with the same Doctor arguments", async () => {
    const refusal = await run().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    const lines = (refusal as Error).message.split("\n");
    expect(lines[0]).toContain("uses schema 999");
    expect(lines.at(-1)).toBe(
      "The local Gateway's CLI supports this database. Run: /opt/gateway/bin/node --max-old-space-size=4096 '/opt/gateway/My Install/openclaw.mjs' --profile test-cli --log-level debug doctor --fix --yes",
    );
    expect(await fs.readFile(database)).toEqual(before);
  });

  it("keeps the normal refusal when the Gateway uses another profile", async () => {
    vi.mocked(readCorrespondingLaunchAgentCommand).mockResolvedValue({
      programArguments,
      environment: { OPENCLAW_PROFILE: "other-profile" },
    });
    await expect(run()).resolves.toBeUndefined();
  });

  it("keeps the normal refusal when no Gateway LaunchAgent is loaded", async () => {
    vi.mocked(readLoadedLaunchAgentState).mockResolvedValue({
      installed: false,
      loadState: { status: "not-loaded" },
      running: false,
      env: {},
      command: null,
    });
    await expect(run()).resolves.toBeUndefined();
    expect(readCorrespondingLaunchAgentCommand).not.toHaveBeenCalled();
  });
});
