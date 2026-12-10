import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adapters = vi.hoisted(() => ({
  spawn: vi.fn(),
  pack: vi.fn(),
  observe: vi.fn(),
  readIndex: vi.fn(),
  future: vi.fn(),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: adapters.spawn,
  execFileSync: adapters.pack,
}));
vi.mock("../../scripts/e2e/lib/plugin-update/process-observer.mjs", () => ({
  observePostCoreCommand: adapters.observe,
}));
vi.mock("../../scripts/e2e/lib/plugin-update/activation.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/e2e/lib/plugin-update/activation.mjs")>()),
  settlePluginUpdate: vi.fn(),
}));
vi.mock("../../scripts/e2e/lib/plugin-index-sqlite.mjs", () => ({
  readPluginInstallIndex: adapters.readIndex,
}));
vi.mock("../../scripts/e2e/lib/update-first-hop-package-fixtures.mjs", () => ({
  packFutureUpdateFixture: adapters.future,
}));

import { settlePluginUpdate } from "../../scripts/e2e/lib/plugin-update/activation.mjs";
import { runConsentScenario } from "../../scripts/e2e/lib/plugin-update/consent-scenario.mjs";

type Observation = { code: number; children: Array<{ argv: string[]; postCore: boolean }> };
class FixtureChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  observation: Observation = { code: 0, children: [] };
  kill() {
    this.exitCode = 0;
    queueMicrotask(() => this.emit("exit", 0));
    return true;
  }
}

type Denial = ReturnType<typeof makeDenial>;
const pluginId = "update-consent-fixture";
const packageName = `@acme/${pluginId}`;
const consentCode = "PLUGIN_CAPABILITY_CONSENT_REQUIRED";
const roots: string[] = [];
let entry: string;
let coreTarball: string;
let configPath: string;
let installPath: string;
let enabled: boolean;
let available: number;
let installed: number;
let record: Record<string, unknown>;
let timeoutExit: number | undefined;
let releaseAware: boolean;
let mutateDenial: ((result: Denial, repair: boolean, child: FixtureChild) => void) | undefined;
const packages = new Map<number, { code: string; integrity: string }>();
const coreVersions = new Map<string, string>();
const tagUpdates: string[][] = [];
const writeJson = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value));
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const hostPackagePath = () => path.join(path.dirname(entry), "package.json");
const toolsFor = (version: number) =>
  Array.from({ length: version }, (_, i) => `consent_tool_${i + 1}`);
function writeOutput(descriptor: unknown, output: string) {
  if (typeof descriptor !== "number") {
    throw new Error("expected scenario-owned output descriptor");
  }
  fs.writeSync(descriptor, output);
}

function makeDenial(coreVersion: string, repair: boolean) {
  return {
    status: repair ? "warning" : "ok",
    after: { version: coreVersion },
    postUpdate: {
      plugins: {
        status: "warning",
        warnings: [{ pluginId, reason: "requires capability consent" }],
        npm: { outcomes: [{ pluginId, status: "error", code: consentCode }] },
      },
    },
  };
}

function saveConfig() {
  writeJson(configPath, { plugins: { entries: { [pluginId]: { enabled } } } });
}

function install(version: number) {
  const artifact = packages.get(version);
  if (!artifact) {
    throw new Error(`unprepared fixture ${version}`);
  }
  const tools = toolsFor(version);
  // The key order is part of the scenario's surface hash.
  const surface: Record<string, string[]> = Object.fromEntries(
    "channels providers tools contracts hooks mcpServers cliCommands cliBackends skills dangerousConfigFlags"
      .split(" ")
      .map((key) => [key, []]),
  );
  surface.tools = tools;
  surface.contracts = tools.map((tool) => `tools: ${tool}`);
  record = {
    version: `${version}.0.0`,
    installPath,
    spec: packageName,
    acceptedSurface: surface,
    acceptedSurfaceHash: createHash("sha256").update(JSON.stringify(surface)).digest("hex"),
    acceptedSurfaceIntegrity: artifact.integrity,
    integrity: artifact.integrity,
    acceptedSurfaceAt: 1,
  };
  installed = version;
  fs.mkdirSync(installPath, { recursive: true });
  fs.writeFileSync(path.join(installPath, "index.js"), artifact.code);
  writeJson(path.join(installPath, "package.json"), { version: `${version}.0.0` });
  saveConfig();
}

// The CLI and registry are test doubles; the complete exported scenario and all its
// consent/payload assertions execute unchanged. No package install or service runs.
function cliReply(args: string[], child: FixtureChild): string {
  if (args[0] === "update" && args.includes("--help")) {
    return "--accept-capabilities";
  }
  if (args[0] === "plugins") {
    if (args[1] === "inspect") {
      return JSON.stringify({
        plugin: { status: enabled ? "loaded" : "disabled", enabled },
        install: record,
        tools: [{ names: enabled ? toolsFor(installed) : [] }],
      });
    }
    if (args[1] === "disable" || args[1] === "enable") {
      enabled = args[1] === "enable";
      saveConfig();
      return "";
    }
    if (args[1] === "install") {
      const spec = args[2] ?? "";
      const version = spec.startsWith("npm-pack:")
        ? Number(/fixture-(\d+)\.tgz$/.exec(spec)?.[1])
        : available;
      if (installed && version > installed && !args.includes("--accept-capabilities")) {
        child.observation.code = 1;
        return "requires capability consent";
      }
      install(version);
      return "";
    }
  }
  if (args[0] !== "update") {
    throw new Error(`unexpected CLI command: ${args.join(" ")}`);
  }
  const repair = args[1] === "repair";
  const coreVersion: string | undefined = repair
    ? readJson(hostPackagePath()).version
    : coreVersions.get(args[args.indexOf("--tag") + 1] ?? "");
  if (!coreVersion) {
    throw new Error("unprepared core update");
  }
  if (!repair) {
    tagUpdates.push(args);
    if (releaseAware && readJson(hostPackagePath()).version !== coreVersion) {
      return JSON.stringify({
        runId: coreVersion,
        status: "running",
        phase: "activating",
        target: { version: coreVersion },
      });
    }
    writeJson(hostPackagePath(), { version: coreVersion });
    child.observation.children.push({ argv: ["node", "update", "post-core"], postCore: true });
  }
  if (args.includes("--accept-capabilities")) {
    install(available);
    if (releaseAware && !repair) {
      return JSON.stringify({
        runId: "explicit-consent",
        status: "skipped",
        reason: "already-current",
        target: { version: coreVersion },
        before: { version: coreVersion },
        phase: "finished",
        steps: [{ step: "plugins", status: "completed" }],
      });
    }
    return JSON.stringify({ status: "ok", after: { version: coreVersion } });
  }
  const result = makeDenial(coreVersion, repair);
  mutateDenial?.(result, repair, child);
  return JSON.stringify(result);
}

beforeEach(() => {
  vi.clearAllMocks();
  packages.clear();
  coreVersions.clear();
  tagUpdates.length = 0;
  mutateDenial = undefined;
  timeoutExit = undefined;
  releaseAware = false;
  vi.stubEnv("OPENCLAW_E2E_COMMAND_TIMEOUT", "");
  vi.stubEnv("OPENCLAW_UPDATE_PACKAGE_SPEC", undefined);
  available = 1;
  installed = 0;
  enabled = true;
  record = {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "consent-scenario-contract-"));
  roots.push(root);
  entry = path.join(root, "host", "openclaw.mjs");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  writeJson(hostPackagePath(), { version: "2026.9.5" });
  coreTarball = path.join(root, "core.tgz");
  fs.writeFileSync(coreTarball, "core artifact placeholder; no archive reader is exercised");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir);
  configPath = path.join(stateDir, "openclaw.json");
  installPath = path.join(stateDir, "extensions", pluginId);
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("NPM_CONFIG_REGISTRY", "");
  vi.stubEnv("npm_config_registry", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  adapters.readIndex.mockImplementation(() => ({
    installRecords: { [pluginId]: structuredClone(record) },
  }));
  adapters.observe.mockImplementation(async (child: FixtureChild) => child.observation);
  vi.mocked(settlePluginUpdate).mockImplementation(async (_entry, run, version) => {
    writeJson(hostPackagePath(), { version });
    return {
      receipt: run,
      pluginStep:
        run.phase === "finished"
          ? run.steps[0]
          : { status: "failed", detail: 'Plugin "' + pluginId + '" requires capability consent.' },
    };
  });
  adapters.future.mockImplementation((_source: string, output: string, index: number) => {
    const targetVersion = `2026.9.${6 + index}`;
    coreVersions.set(output, targetVersion);
    return { targetVersion };
  });
  adapters.pack.mockImplementation((command: string, args: string[], options: { cwd: string }) => {
    expect(command).toBe("npm");
    expect(args.slice(0, 2)).toEqual(["pack", "--pack-destination"]);
    const version = Number(readJson(path.join(options.cwd, "package.json")).version.split(".")[0]);
    const artifactRoot = args[2];
    if (!artifactRoot || path.dirname(artifactRoot) !== os.tmpdir()) {
      throw new Error("expected isolated scenario artifact root");
    }
    if (!roots.includes(artifactRoot)) {
      roots.push(artifactRoot);
    }
    const filename = `fixture-${version}.tgz`;
    const bytes = Buffer.from(`fixture archive ${version}`);
    fs.writeFileSync(path.join(artifactRoot, filename), bytes);
    packages.set(version, {
      code: fs.readFileSync(path.join(options.cwd, "index.js"), "utf8"),
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    });
    return filename;
  });
  adapters.spawn.mockImplementation(
    (command: string, args: string[], options: { stdio: unknown[] }) => {
      const child = new FixtureChild();
      if (
        command === process.execPath &&
        args[0] === "scripts/e2e/lib/plugins/npm-registry-server.mjs"
      ) {
        available = Math.max(
          ...args.filter((arg) => /^\d+\.0\.0$/.test(arg)).map(Number.parseFloat),
        );
        const portFile = args[1];
        if (!portFile) {
          throw new Error("missing registry port file");
        }
        fs.writeFileSync(portFile, "34567");
        return child;
      }
      expect(command).toBe("bash");
      const entryIndex = args.indexOf(entry);
      expect(entryIndex).toBeGreaterThan(0);
      const cliArgs = args.slice(entryIndex + 1);
      const code = cliArgs[0] === "update" && cliArgs.includes("--tag") ? timeoutExit : undefined;
      if (code) {
        child.observation.code = code;
      }
      writeOutput(
        options.stdio[code ? 2 : 1],
        code ? "package replacement still running" : cliReply(cliArgs, child),
      );
      return child;
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const runScenario = (options?: Parameters<typeof runConsentScenario>[2]) =>
  runConsentScenario(entry, coreTarball, options);

it.each(["extended-stable", "frozen"])(
  "preserves consent through the %s update scenario",
  async (host) => {
    if (host === "extended-stable") {
      writeJson(hostPackagePath(), { version: "2026.9.33" });
    }
    await expect(
      runScenario(host === "frozen" ? { coreUpdateConsent: false } : undefined),
    ).resolves.toBeUndefined();
    expect(installed).toBe(host === "frozen" ? 2 : 3);
    expect(fs.existsSync(path.join(installPath, "index.js"))).toBe(true);
    if (host === "extended-stable") {
      expect(tagUpdates.map((args) => args.includes("--channel"))).toEqual([true, false]);
      expect(tagUpdates[0]?.slice(1, 3)).toEqual(["--channel", "stable"]);
      const updateSpawns = adapters.spawn.mock.calls.filter(([, args]) => args.includes("--tag"));
      expect(updateSpawns.map((call) => call[2].env.OPENCLAW_UPDATE_PACKAGE_SPEC)).toEqual(
        tagUpdates.map((args) => args[args.indexOf("--tag") + 1]),
      );
      const repairSpawns = adapters.spawn.mock.calls.filter(([, args]) => args.includes("repair"));
      expect(repairSpawns.length).toBeGreaterThan(0);
      for (const call of repairSpawns) {
        expect(call[2].env.OPENCLAW_UPDATE_PACKAGE_SPEC).toBeUndefined();
      }
    } else if (host === "frozen") {
      expect(adapters.future).not.toHaveBeenCalled();
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"core-update-consent"'));
    }
  },
);

it("reports a core update timeout (exit 124) with retained diagnostics", async () => {
  timeoutExit = 124;
  await expect(runScenario()).rejects.toThrow(
    /update-denied timed out after 900s .*ledger: .*runs\.json\n\npackage replacement still running/,
  );
  const scenarioRoot = roots.find((root) =>
    path.basename(root).startsWith("openclaw-update-consent-"),
  );
  if (!scenarioRoot) {
    throw new Error("missing scenario evidence root");
  }
  const runs = readJson(path.join(scenarioRoot, "runs.json"));
  expect(runs.at(-1)).toMatchObject({ label: "update-denied", code: 124 });
  const updateSpawn = adapters.spawn.mock.calls.find(([, args]) => args.includes("--tag"));
  expect(updateSpawn?.[2].env.OPENCLAW_E2E_COMMAND_TIMEOUT).toBe("900s");
});

it("requires a fresh explicit consent run after release-aware boot", async () => {
  releaseAware = true;
  await expect(runScenario()).resolves.toBeUndefined();
  expect(installed).toBe(3);
  expect(tagUpdates).toHaveLength(3);
  expect(tagUpdates[2]).toEqual(tagUpdates[1]);
  const updateSpawns = adapters.spawn.mock.calls.filter(([, args]) => args.includes("--tag"));
  expect(updateSpawns.map((call) => call[2].env.OPENCLAW_UPDATE_PACKAGE_SPEC)).toEqual(
    tagUpdates.map((args) => args[args.indexOf("--tag") + 1]),
  );
});

it.each(["another plugin", "update widening", "repair widening", "restart"])(
  "rejects invalid consent handling: %s",
  async (fault) => {
    mutateDenial = (result, repair, child) => {
      if (fault === "another plugin") {
        result.postUpdate.plugins.warnings = [
          { pluginId: "another-plugin", reason: "requires capability consent" },
        ];
      } else if (fault === "restart") {
        if (!repair) {
          child.observation.children.push({ argv: ["gateway", "restart"], postCore: false });
        }
      } else if (repair === (fault === "repair widening")) {
        install(available);
      }
    };
    await expect(runScenario()).rejects.toThrow(
      fault === "restart" ? "denied update attempted a Gateway restart" : undefined,
    );
  },
);
