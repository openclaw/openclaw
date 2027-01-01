import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import { ExpectedCliError } from "./cli/expected-cli-error.js";
import { runMainOrRootHelp } from "./entry.js";
import { StartupMaintenanceRequiredError } from "./infra/startup-maintenance-required.js";
import type { PluginRuntime } from "./plugin-sdk/runtime-store.js";
import { buildPluginApi } from "./plugins/api-builder.js";
import { instrumentPluginInstanceApi } from "./plugins/api-facades.js";
import { PluginInstance } from "./plugins/plugin-instance.js";
import type { OpenClawPluginCliRegistrar } from "./plugins/plugin-registration.types.js";

describe("entry run-main boundary", () => {
  let previousExitCode: typeof process.exitCode;
  let errorSpy: MockInstance<typeof console.error>;
  let instance: PluginInstance | undefined;
  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.doUnmock("./cli/run-main.js");
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = previousExitCode;
    await instance?.dispose();
    instance = undefined;
  });

  it.each(["command", "startup", "expected"] as const)("frames a %s failure", async (phase) => {
    const message = "Enable the workboard plugin.";
    const error =
      phase === "expected"
        ? new ExpectedCliError({ message, humanOutput: message, machineOutput: message })
        : new Error("synthetic CLI failure");
    const runCli = async () => {
      throw error;
    };
    // mock-isolation: Distinguish import failure from failure inside the loaded command.
    vi.doMock("./cli/run-main.js", async () => (phase === "startup" ? runCli() : { runCli }));
    await runMainOrRootHelp(["node", "openclaw", "status"]);
    expect(process.exitCode).toBe(1);
    if (phase === "expected") {
      expect(errorSpy.mock.calls).toEqual([[message]]);
    } else {
      const startup = phase === "startup";
      expect(errorSpy).toHaveBeenCalledWith(
        `[openclaw] ${startup ? "Could not start the CLI." : "The CLI command failed."}`,
      );
      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(startup ? "The CLI command failed" : "Could not start the CLI"),
      );
    }
  });

  it.each<[string, NodeJS.ProcessEnv, string[], "rejected" | "help" | "runs" | "dispatches"]>([
    ["rejects", {}, ["status"], "rejected"],
    ["dispatches a container command with", {}, ["--container", "demo", "status"], "dispatches"],
    [
      "dispatches a container gateway run with",
      {},
      ["--container", "demo", "gateway", "run"],
      "dispatches",
    ],
    [
      "dispatches an env-selected container gateway run with",
      { OPENCLAW_CONTAINER: "demo" },
      ["gateway", "run"],
      "dispatches",
    ],
    [
      "rejects a bypassed container gateway run with",
      { OPENCLAW_CONTAINER: "demo", OPENCLAW_CLI_CONTAINER_BYPASS: "1" },
      ["gateway", "run"],
      "rejected",
    ],
    ["shows root help with", {}, ["--help"], "help"],
    ["shows root help for `help` with", {}, ["help"], "help"],
    ["shows root help for `help --help` with", {}, ["help", "--help"], "help"],
    ["shows root help for `help --no-color` with", {}, ["help", "--no-color"], "help"],
    ["shows root help for `help help` with", {}, ["help", "help"], "help"],
    ["shows root help for `--help help` with", {}, ["--help", "help"], "help"],
    ["dispatches container help with", {}, ["--container", "demo", "help"], "dispatches"],
    ["keeps a custom state dir with", { OPENCLAW_STATE_DIR: "/custom" }, ["status"], "runs"],
    ["keeps a custom workspace with", { OPENCLAW_WORKSPACE_DIR: "/custom" }, ["status"], "runs"],
  ])("%s an invalid OPENCLAW_PROFILE", async (_name, overrides, args, outcome) => {
    for (const key of [
      "OPENCLAW_CONTAINER",
      "OPENCLAW_CLI_CONTAINER_BYPASS",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_WORKSPACE_DIR",
    ]) {
      vi.stubEnv(key, overrides[key]);
    }
    vi.stubEnv("OPENCLAW_PROFILE", "my profile");
    const runCli = vi.fn(async () => {});
    const outputPrecomputedRootHelpText = vi.fn(() => true);
    // mock-isolation: Observe whether startup reaches command loading without running a command.
    vi.doMock("./cli/run-main.js", () => ({ runCli }));
    // mock-isolation: Built help metadata is absent from source checkouts.
    vi.doMock("./cli/root-help-metadata.js", () => ({ outputPrecomputedRootHelpText }));
    try {
      await runMainOrRootHelp(["node", "openclaw", ...args]);
    } finally {
      vi.doUnmock("./cli/root-help-metadata.js");
    }
    expect(runCli).toHaveBeenCalledTimes(outcome === "runs" || outcome === "dispatches" ? 1 : 0);
    expect(outputPrecomputedRootHelpText).toHaveBeenCalledTimes(outcome === "help" ? 1 : 0);
    expect(process.env.OPENCLAW_PROFILE).toBe(outcome === "runs" ? "my profile" : undefined);
    expect(process.exitCode ?? 0).toBe(outcome === "rejected" ? 2 : 0);
    expect(errorSpy.mock.calls).toEqual(
      outcome === "rejected"
        ? [[expect.stringContaining('Invalid OPENCLAW_PROFILE "my profile"')]]
        : [],
    );
  });

  const newer = new StartupMaintenanceRequiredError("newer-schema", "State schema is too new");
  it.each([
    { command: "run", error: newer, code: 78 },
    { command: "run", error: new Error("Startup failed", { cause: newer }), code: 78 },
    { command: "run", error: new Error(newer.message), code: 1 },
    {
      command: "run",
      error: new StartupMaintenanceRequiredError("state-migrations", "Pending migration"),
      code: 1,
    },
    { command: "status", error: newer, code: 1 },
  ])("exits with $code for node $command on $error.message", async ({ command, error, code }) => {
    vi.stubEnv("OPENCLAW_DEBUG", "0");
    // mock-isolation: Exercise the exit boundary without starting a persistent node host.
    vi.doMock("./cli/run-main.js", async () => ({
      runCli: async () => {
        throw error;
      },
    }));
    await runMainOrRootHelp(["node", "openclaw", "--profile", "fixture", "node", command]);
    expect(process.exitCode).toBe(code);
    if (code === 78) {
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(newer.message));
    }
  });

  it("shows a redacted connect startup failure with root options", async () => {
    vi.stubEnv("OPENCLAW_DEBUG", "0");
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "");
    const token = "sk-abcdefghijklmnopqrstuv";
    // mock-isolation: Fail during CLI setup before the connect action can report its own error.
    vi.doMock("./cli/run-main.js", async () => ({
      runCli: async () => {
        throw new Error(`Node startup failed. Authorization: Bearer ${token}`, {
          cause: new Error("private nested diagnostic"),
        });
      },
    }));
    await runMainOrRootHelp(["node", "openclaw", "--profile", "fixture", "connect", "--ephemeral"]);
    expect(process.exitCode).toBe(1);
    const output = errorSpy.mock.calls.map(([line]) => String(line)).join("\n");
    expect(output).toContain("[openclaw] The CLI command failed.");
    expect(output).toContain("[openclaw] Reason: Node startup failed.");
    expect(output).not.toContain(token);
    expect(output).not.toMatch(/private nested diagnostic|Stack:/u);
  });

  it.each([false, true])("reports plugin action failures (JSON: %s)", async (json) => {
    const message = "--limit must be a positive integer";
    instance = new PluginInstance("fixture");
    let registrar: OpenClawPluginCliRegistrar | undefined;
    const api = instrumentPluginInstanceApi(
      buildPluginApi({
        id: "fixture",
        name: "fixture",
        source: "test",
        registrationMode: "discovery",
        config: {},
        runtime: {} as PluginRuntime,
        resolvePath: (value) => value,
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        handlers: { registerCli: (value) => (registrar = value) },
      }),
      instance,
    );
    api.registerCli(
      ({ program }) => {
        program
          .command("fail")
          .option("--json")
          .action(() => {
            throw new Error(message);
          });
      },
      { commands: ["fail"] },
    );
    const host = new Command();
    await registrar?.({ program: host, parentPath: [], config: {}, logger: api.logger });
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const runCli = vi.fn(async (argv: string[]) => {
      await host.parseAsync(argv);
    });
    // mock-isolation: This command runs on the fixture program, not the real CLI runtime.
    vi.doMock("./cli/run-main.js", async () => ({ runCli }));
    const argv = ["node", "openclaw", "fail", ...(json ? ["--json"] : [])];
    await runMainOrRootHelp(argv);
    expect(runCli).toHaveBeenCalledWith(argv, {
      additionalStartupTrace: expect.any(Object),
      runtimeRecoveryEnv: expect.any(Object),
      retainConsoleRoutingUntilProcessExit: true,
    });

    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls).toEqual([[message]]);
    const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(json ? JSON.parse(output) : output).toEqual(
      json ? { ok: false, error: { type: "cli_error", message } } : "",
    );
  });
});

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.each([
  { json: true, phase: "finalize", trace: true, marker: "1" },
  { json: false, phase: "command", trace: false, marker: undefined },
] as const)(
  "preserves $phase failure output after installation replacement (JSON: $json, trace: $trace, updater marker: $marker)",
  async ({ json, phase, trace, marker }) => {
    const failureMessage = `${marker === undefined ? "global-install-failed: " : ""}original update failure`;
    const root = await fs.realpath(dirs.make("openclaw-entry-replacement-"));
    const sources = [
      "src/entry.ts",
      "src/shared/detached-async-context.ts",
      "src/shared/global-singleton.ts",
      "src/cli/dotenv.ts",
      "src/logging.ts",
      "src/cli/failure-output.ts",
      "src/cli/json-output-mode.ts",
      "src/logging/json-console-line.ts",
      "src/cli/startup-trace.ts",
    ];
    const runMainPath = path.join(root, "run-main.mts");
    const relocated = new Map(
      sources.map((file, index) => [path.resolve(file), path.join(root, `owner-${index}.mts`)]),
    );
    relocated.set(path.resolve("src/cli/run-main.ts"), runMainPath);
    for (const [source, destination] of relocated) {
      if (destination === runMainPath) {
        continue;
      }
      const code = (await fs.readFile(source, "utf8")).replace(
        /(from\s+|import\(|import\s+)"([^"\n]+)"/g,
        (_match, prefix: string, specifier: string) => {
          const target = specifier.startsWith(".")
            ? path.resolve(path.dirname(source), specifier).replace(/\.js$/, ".ts")
            : undefined;
          return `${prefix}${JSON.stringify(target ? pathToFileURL(relocated.get(target) ?? target).href : import.meta.resolve(specifier))}`;
        },
      );
      await fs.writeFile(destination, code);
    }
    await fs.writeFile(
      runMainPath,
      `
import fs from 'node:fs/promises';
export async function runCli() {
  await Promise.all(${JSON.stringify([...relocated.values()])}.map(file => fs.rm(file)));
  ${phase === "command" ? `throw new Error(${JSON.stringify(failureMessage)});` : ""}
}
`,
    );
    const runner = path.join(root, "runner.mts");
    await fs.writeFile(
      runner,
      `
${trace ? "process.argv.push('gateway');" : ""}
const { runMainOrRootHelp } = await import(${JSON.stringify(pathToFileURL(relocated.get(path.resolve("src/entry.ts"))!).href)});
const fail = async () => { throw new Error(${JSON.stringify(failureMessage)}); };
await runMainOrRootHelp(['node', 'openclaw', 'update', ${json ? "'--json'" : "'--yes'"}], {
  ${phase === "finalize" ? "finalize: fail," : ""}
});
`,
    );
    const result = await new Promise<{ stdout: string; stderr: string; code?: string | number }>(
      (resolve) => {
        execFile(
          process.execPath,
          ["--import", path.resolve("scripts/tsx.mjs"), runner],
          {
            cwd: root,
            env: {
              ...process.env,
              OPENCLAW_STATE_DIR: path.join(root, "state"),
              OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
              OPENCLAW_DEBUG: "0",
              OPENCLAW_UPDATE_IN_PROGRESS: marker,
              OPENCLAW_GATEWAY_STARTUP_TRACE: trace ? "1" : "0",
              NODE_OPTIONS: "",
              VITEST: "",
              VITEST_POOL_ID: "",
              VITEST_WORKER_ID: "",
              TSX_TSCONFIG_PATH: path.resolve("tsconfig.json"),
            },
          },
          (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? error.code : 0 }),
        );
      },
    );
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain(failureMessage);
    expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
    if (trace) {
      expect(result.stderr).toContain("startup trace: entry.run-main-import");
    }
    if (json) {
      const expected = { ok: false, error: { message: failureMessage } };
      expect(JSON.parse(result.stdout)).toMatchObject(expected);
    } else {
      expect(result.stdout).toBe("");
    }
  },
);
