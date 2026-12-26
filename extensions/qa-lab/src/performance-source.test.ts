import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { QaGatewayChildParams } from "./gateway-child-setup.js";
import type { QaScenarioCommandExecution } from "./test-file-scenario-command-lifecycle.js";

const owner = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("./gateway-child.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-child.js")>()),
  createQaGatewayChild: () => owner,
}));
const processOwner = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./test-file-scenario-command-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./test-file-scenario-command-lifecycle.js")>()),
  runQaScenarioCommandLifecycle: processOwner.run,
}));
import { withQaSourceGateway } from "./performance-source-gateway.js";
import { runQaSourcePerformance } from "./performance-source.js";

let root: string;
let child: ChildProcess | undefined;
let captured: QaGatewayChildParams;
let configPath: string;
let health: () => Promise<unknown> = async () => ({ ok: true });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "qa-source-owner-"));
  configPath = path.join(root, "gateway.json");
  health = async () => ({ ok: true });
  owner.start.mockImplementation(async (params: QaGatewayChildParams) => {
    captured = params;
    child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    const config = params.mutateConfig?.({
      agents: {
        entries: { qa: { model: { primary: "mock-openai/fixture-model" } } },
        defaults: { model: { primary: "mock-openai/fixture-model" } },
      },
      gateway: { port: 43123, auth: { mode: "token", token: "fixture-token" } },
    });
    await fs.writeFile(configPath, JSON.stringify(config));
    await params.prepareState?.({ configPath, runtimeEnv: {}, stateDir: root, tempRoot: root });
    return {
      call: () => health(),
      runtimeEnv: {
        OPENCLAW_GATEWAY_TOKEN: "fixture-token",
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_GATEWAY_HOST_LIFELINE: "stdin",
      },
      logs: () => "fixture source Gateway\n",
    };
  });
  owner.stop.mockImplementation(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    return { process: "confirmed-stopped", errors: [] };
  });
});
afterEach(async () => {
  await owner.stop();
  child = undefined;
  await fs.rm(root, { recursive: true, force: true });
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it("preserves the QA agent and model while applying isolated source Gateway settings", async () => {
  await withQaSourceGateway(root, root, async () => {});
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  expect(config.agents).toMatchObject({
    entries: { qa: { model: { primary: "mock-openai/fixture-model" } } },
    defaults: { model: { primary: "mock-openai/fixture-model" } },
  });
  expect(config).toMatchObject({
    browser: { enabled: false },
    update: { checkOnStart: false },
    models: { catalogRefresh: { enabled: false } },
    gateway: {
      mode: "local",
      bind: "loopback",
      port: 43123,
      auth: { mode: "token", token: "fixture-token" },
      controlUi: { enabled: false },
      tailscale: { mode: "off" },
    },
    plugins: { enabled: true, entries: { browser: { enabled: false } } },
  });
  expect(captured.runtimeEnvPatch).toMatchObject({
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_TEST_FAST: undefined,
  });
  expect(child?.signalCode).toBe("SIGKILL");
  expect(await fs.readFile(path.join(root, "cli-gateway.log"), "utf8")).toContain(
    "fixture source Gateway",
  );
});

it.each(["startup", "health", "benchmark", "artifact"])(
  "drains the owned Gateway after %s failure",
  async (failure) => {
    if (failure === "startup") {
      owner.start.mockImplementationOnce(async () => {
        child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
        throw new Error("startup failure");
      });
    }
    if (failure === "health") {
      health = async () => {
        throw new Error("health failure");
      };
    }
    await expect(
      withQaSourceGateway(
        root,
        failure === "artifact" ? path.join(root, "absent") : root,
        async () => {
          if (failure === "benchmark") {
            throw new Error("benchmark failure");
          }
        },
      ),
    ).rejects.toThrow();
    expect(child?.signalCode).toBe("SIGKILL");
  },
);

it("bounds a stalled final readiness call within the shared startup budget", async () => {
  health = () => new Promise(() => {});
  await expect(
    withQaSourceGateway(
      root,
      root,
      async () => {
        throw new Error("benchmark must not start");
      },
      { startupTimeoutMs: 30 },
    ),
  ).rejects.toThrow("shared HTTP/WebSocket startup budget");
  expect(child?.signalCode).toBe("SIGKILL");
});

it("rejects unconfirmed process cleanup even after a successful probe", async () => {
  const stop = owner.stop.getMockImplementation()!;
  owner.stop.mockImplementationOnce(async () => {
    await stop();
    return { process: "unconfirmed", errors: [new Error("leak")] };
  });
  await expect(withQaSourceGateway(root, root, async () => {})).rejects.toThrow(
    "cleanup unconfirmed",
  );
});

it.each([
  { transported: false, cleanupFails: false },
  { transported: true, cleanupFails: false },
  { transported: false, cleanupFails: true },
  { transported: true, cleanupFails: true },
  { transported: false, cleanupFails: false, missingDefault: true },
])(
  "preserves failure evidence and stops after uncertain cleanup: %j",
  async ({ transported, cleanupFails, missingDefault = false }) => {
    if (cleanupFails) {
      const stop = owner.stop.getMockImplementation()!;
      owner.stop.mockImplementationOnce(async () => {
        await stop();
        return { process: "unconfirmed", errors: [] };
      });
    }
    const transport = {
      prefix: ["/fixture/sudo", "-u", "openclaw-sut", "--"],
      binary: "/candidate/node",
      cwd: root,
      env: { HOME: "/home/openclaw-sut", PATH: "/candidate/bin" },
      gatewayProxy: ["/trusted/proxy", "gateway"],
      cleanupProxy: ["/trusted/proxy", "cleanup"],
    };
    if (transported) {
      vi.stubEnv("OPENCLAW_PERFORMANCE_TRANSPORT_JSON", JSON.stringify(transport));
      vi.stubEnv("GH_TOKEN", "evaluator-sentinel");
    }
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        scripts: {
          "test:gateway:cpu-scenarios": "fixture",
          "test:extensions:memory": "fixture",
          openclaw: "fixture",
          "test:sqlite:perf:smoke": "fixture",
        },
      }),
    );
    for (const name of [
      "openclaw.mjs",
      "scripts/profile-extension-memory.mts",
      "scripts/bench-sqlite-state.ts",
    ]) {
      await fs.writeFile(path.join(root, name), "");
    }
    const output = path.join(root, "output");
    const commands: Array<{ command: string; args: string[] }> = [];
    processOwner.run.mockImplementation(async (execution: QaScenarioCommandExecution) => {
      let command = execution.command,
        args = execution.args;
      if (command === "/fixture/sudo") {
        expect(execution.env.GH_TOKEN).toBeUndefined();
        expect(args.some((arg) => arg.includes("evaluator-sentinel"))).toBe(false);
        const index = args.findIndex((arg) => arg === "/candidate/node" || arg === "pnpm");
        command = args[index]!;
        args = args.slice(index + 1);
      }
      commands.push({ command, args });
      const result = (stdout = "fixture output\n") => ({ exitCode: 0, stdout, stderr: "" });
      const write = async (file: string, text = "{}\n") => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, text);
      };
      if (command === "git") {
        return result("a".repeat(40) + "\n");
      }
      if (args[0] === "-e") {
        if (args[1]?.includes("mkdirSync")) {
          await fs.mkdir(args[2]!, { recursive: true });
        } else if (args[1]?.includes("readFileSync")) {
          const content = await fs.readFile(args[2]!, "utf8");
          execution.onOutput?.("stdout", Buffer.from(content));
          return {
            ...result(content.slice(0, 1024 * 1024)),
            ...(content.length > 1024 * 1024 ? { stdoutTruncated: true } : {}),
          };
        } else if (args[1]?.includes("copyFileSync")) {
          await fs.copyFile(args[2]!, args[3]!);
        }
      }
      if (args.includes("--help")) {
        return result(
          (missingDefault ? "" : "  default (base)\n") +
            "  fiftyPlugins (plugins)\n  unrelated (ignored)\n",
        );
      }
      if (args[0] === "test:gateway:cpu-scenarios") {
        const dir = args[args.indexOf("--output-dir") + 1]!;
        await write(
          path.join(dir, "gateway-startup-bench.json"),
          JSON.stringify({ padding: "x".repeat(1024 * 1024 + 64) }),
        );
        await write(path.join(dir, "summary.json"));
      }
      if (args[0] === "test:extensions:memory") {
        return { exitCode: 23, stdout: "", stderr: "extension fixture failure" };
      }
      if (args.includes("suite")) {
        await write(
          path.join(root, args[args.indexOf("--output-dir") + 1]!, "qa-suite-summary.json"),
        );
      }
      if (args.includes("--entry")) {
        expect(command).toBe(process.execPath);
        expect(execution.env.OPENCLAW_GATEWAY_HOST_LIFELINE).toBeUndefined();
        expect(execution.env.OPENCLAW_BENCH_TRANSPORT_JSON).toBe(
          transported ? JSON.stringify(transport) : undefined,
        );
        await write(args[args.indexOf("--output") + 1]!);
      }
      if (args[0] === "test:sqlite:perf:smoke") {
        await write(path.join(root, ".artifacts/sqlite-perf/smoke.json"));
      }
      if (args.some((arg) => arg.endsWith("/openclaw-performance-source-summary.mts"))) {
        expect(command).toBe(process.execPath);
        await write(
          path.join(output, "source-details.md"),
          "Detailed metrics from the maintained projection\n",
        );
      }
      return result();
    });
    const report = await runQaSourcePerformance({
      targetRoot: root,
      outputDir: output,
      repeat: 2,
      model: "fixture-model",
    });
    expect(report.status, JSON.stringify(report.errors)).toBe("fail");
    expect(report.errors).toHaveLength(1 + Number(cleanupFails) + Number(missingDefault));
    expect(report.probes.map((probe) => probe.id)).toEqual([
      "gateway-cpu",
      "extension-memory",
      "mock-hello-1",
      "mock-hello-2",
      "cli-startup",
      ...(cleanupFails ? [] : ["sqlite-perf-smoke", "source-summary"]),
    ]);
    expect(
      commands.filter((execution) => execution.args[0] === "test:extensions:memory"),
    ).toHaveLength(1);
    const startup = commands.find(
      (execution) => execution.args[0] === "test:gateway:cpu-scenarios",
    );
    if (missingDefault) {
      expect(startup).toBeUndefined();
      expect(report.probes[0]).toMatchObject({
        id: "gateway-cpu",
        status: "fail",
        reason: expect.stringContaining("required default"),
      });
    } else {
      expect(startup?.args.slice(-4)).toEqual([
        "--startup-case",
        "default",
        "--startup-case",
        "fiftyPlugins",
      ]);
    }
    expect(
      JSON.parse(await fs.readFile(path.join(output, "qa-performance.json"), "utf8")),
    ).toMatchObject({ status: "fail", repeat: 2 });
    expect(commands.some(({ args }) => args[0] === "test:sqlite:perf:smoke")).toBe(!cleanupFails);
    if (!cleanupFails) {
      expect(await fs.readFile(path.join(output, "qa-performance.md"), "utf8")).toContain(
        "Detailed metrics from the maintained projection",
      );
    }
    if (transported) {
      expect(captured.command?.executablePath).toBe("/trusted/proxy");
      expect(captured.command?.argsPrefix?.[0]).toBe("gateway");
      expect(
        processOwner.run.mock.calls.some(
          ([execution]) =>
            execution.command === "/trusted/proxy" && execution.args[0] === "cleanup",
        ),
      ).toBe(true);
    }
  },
);

it.each(["ENOENT", "EACCES"])(
  "keeps source preflight %s distinct from unavailable workloads",
  async (code) => {
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        scripts: {
          "test:gateway:cpu-scenarios": "fixture",
          "test:extensions:memory": "fixture",
          openclaw: "fixture",
        },
      }),
    );
    await fs.writeFile(path.join(root, "openclaw.mjs"), "");
    processOwner.run.mockResolvedValue({ exitCode: 0, stdout: "a".repeat(40), stderr: "" });
    const access = fs.access;
    const error = Object.assign(new Error(`${code}: source probe entrypoint`), { code });
    const spy = vi.spyOn(fs, "access").mockImplementation((...args) => {
      if (String(args[0]).includes("profile-extension-memory")) {
        return Promise.reject(error);
      }
      return access(...args);
    });
    try {
      const report = await runQaSourcePerformance({
        targetRoot: root,
        outputDir: path.join(root, "output"),
        repeat: 1,
        model: "fixture-model",
      });
      expect(report.status).toBe(code === "ENOENT" ? "unsupported" : "fail");
      expect(report.errors).toEqual(code === "ENOENT" ? [] : [error.message]);
      expect(owner.start).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  },
);
