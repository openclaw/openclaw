import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readCorrespondingLaunchAgentCommand,
  readLoadedLaunchAgentState,
} from "../daemon/launchd-runtime.js";
import { OpenClawDatabaseSchemaPreflightError } from "../state/openclaw-database-preflight.messages.js";
import { prepareDoctorCliStartup } from "./run-main-doctor-startup.js";

const { preflight } = vi.hoisted(() => ({ preflight: vi.fn() }));
vi.mock("../commands/doctor-database-preflight.js", () => ({
  prepareDoctorDatabasePreflight: preflight,
}));
vi.mock("../commands/doctor-update-schema-guard.js", () => ({
  preflightUpdateDoctorCli: async () => {
    await preflight();
  },
}));
vi.mock("../daemon/launchd-runtime.js", () => ({
  readLoadedLaunchAgentState: vi.fn(),
  readCorrespondingLaunchAgentCommand: vi.fn(),
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const initialExitCode = process.exitCode;

describe("doctor --fix with a schema newer than the invoking CLI", () => {
  let root: string;
  let database: string;
  let receipt: string;
  let before: Buffer;
  let programArguments: string[];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-doctor-schema-handoff-"));
    const stateDir = path.join(root, "profile");
    const packageRoot = path.join(root, "gateway");
    database = path.join(stateDir, "state", "openclaw.sqlite");
    receipt = path.join(root, "repair.json");
    await fs.mkdir(path.dirname(database), { recursive: true });
    {
      using db = new DatabaseSync(database);
      db.exec("PRAGMA user_version=42");
    }
    before = await fs.readFile(database);
    await fs.mkdir(packageRoot);
    await fs.writeFile(
      path.join(packageRoot, "package.json"),
      '{"name":"openclaw","version":"2026.12.1"}',
    );
    const entry = path.join(packageRoot, "openclaw.mjs");
    await fs.writeFile(
      entry,
      `import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const database = path.join(process.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite");
using db = new DatabaseSync(database, { readOnly: true });
const version = db.prepare("PRAGMA user_version").get().user_version;
const args = process.argv.slice(2);
if (args.includes("--lint")) {
  if (args.join(" ") !== "doctor --lint --json --only core/doctor/database-engine") throw new Error("unsafe probe");
  console.log(JSON.stringify({ ok: true, checksRun: 1, databaseStores: [
    { family: "state", observed: "sqlite", path: database, schema: { version, expectedVersion: Number(process.env.TEST_READER) } },
  ] }));
} else {
  fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ args, version, profile: process.env.OPENCLAW_PROFILE, config: process.env.OPENCLAW_CONFIG_PATH, inheritedServiceSecret: process.env.TEST_SERVICE_ONLY_SECRET ?? null }));
  process.exitCode = 7;
}`,
    );
    programArguments = [process.execPath, "--max-old-space-size=24576", entry, "gateway", "run"];
    vi.stubEnv("OPENCLAW_HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "operator.json"));
    vi.stubEnv("OPENCLAW_PROFILE", "test-handoff");
    vi.stubEnv("TEST_READER", "42");
    vi.stubEnv("OPENCLAW_DOCTOR_GATEWAY_CLI_HANDOFF", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH", undefined);
    preflight.mockRejectedValue(
      new OpenClawDatabaseSchemaPreflightError(
        [{ kind: "state", path: database, foundVersion: 42, supportedVersion: 41 }],
        { operation: "doctor" },
      ),
    );
    vi.mocked(readLoadedLaunchAgentState).mockResolvedValue({
      installed: true,
      loadState: { status: "loaded" },
      running: true,
      env: {},
      command: null,
      launchAgent: {
        target: "gui/1000/ai.openclaw.test-handoff",
        sourcePath: path.join(root, "fixture.plist"),
        program: process.execPath,
        programArguments,
        environment: {},
      },
    });
    vi.mocked(readCorrespondingLaunchAgentCommand).mockResolvedValue({
      programArguments,
      environment: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH!,
        OPENCLAW_PROFILE: "test-handoff",
        TEST_SERVICE_ONLY_SECRET: "fixture-only",
      },
    });
    Object.defineProperty(process, "platform", { ...originalPlatform, value: "darwin" });
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", originalPlatform);
    process.exitCode = initialExitCode;
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    await fs.rm(root, { force: true, recursive: true });
  });

  const run = (flags = ["--fix", "--yes", "--non-interactive"]) =>
    prepareDoctorCliStartup([process.execPath, "openclaw.mjs", "doctor", ...flags], {
      json: false,
    });

  it("uses the service CLI on schema 42 and returns its real exit status", async () => {
    await expect(run()).resolves.toEqual({ handled: true });
    expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toEqual({
      args: ["doctor", "--fix", "--yes", "--non-interactive"],
      version: 42,
      profile: "test-handoff",
      config: process.env.OPENCLAW_CONFIG_PATH,
      inheritedServiceSecret: null,
    });
    expect(process.exitCode).toBe(7);
    expect(await fs.readFile(database)).toEqual(before);
  });

  it("keeps the original refusal when a service runtime flag can redirect state", async () => {
    vi.mocked(readCorrespondingLaunchAgentCommand).mockResolvedValue({
      environment: {
        OPENCLAW_PROFILE: "test-handoff",
        OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR!,
        OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH!,
      },
      programArguments: [
        programArguments[0]!,
        "--env-file=/unverified.env",
        ...programArguments.slice(1),
      ],
    });
    await expect(run()).rejects.toThrow("uses schema 42; this build supports 41");
    await expect(fs.stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the original refusal when the Gateway owns a different profile", async () => {
    vi.mocked(readCorrespondingLaunchAgentCommand).mockResolvedValue({
      programArguments,
      environment: { OPENCLAW_PROFILE: "other-profile" },
    });
    await expect(run()).rejects.toThrow("uses schema 42; this build supports 41");
    await expect(fs.stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the original refusal when the candidate also lacks schema 42 support", async () => {
    vi.stubEnv("TEST_READER", "41");
    await expect(run()).rejects.toThrow("uses schema 42; this build supports 41");
    await expect(fs.stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never delegates native update Doctor", async () => {
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
    await expect(run()).rejects.toThrow("uses schema 42; this build supports 41");
    expect(readLoadedLaunchAgentState).not.toHaveBeenCalled();
  });
});
