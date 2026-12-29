import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  useFixtureReceipts,
} from "../../test/helpers/fixture-receipts.js";
import { updateFinalizeCommand } from "../cli/update-cli/update-command-finalize.js";
import { convergePostCoreUpdatePlugins } from "../cli/update-cli/update-command-resume.js";
import { UpdateFinalizationLifecycle } from "../cli/update-cli/update-finalization-lifecycle.js";
import { runInstallCommand } from "../infra/install-command.js";
import { readCommandProcessCleanup } from "../process/exec-result.js";
import * as execSpawn from "../process/exec-spawn.js";
import type { CommandOptions } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { expectedNpmCommand, npmCommandArgs } from "../test-utils/npm-command.js";
import { loadInstalledPluginIndexInstallRecords } from "./installed-plugin-index-records.js";
import { seedInstalledPluginIndex } from "./test-helpers/installed-plugin-index.js";
import {
  useUpdateControl,
  withPluginState,
  acceptCapabilities,
} from "./update-authority.test-support.js";
import { updateNpmInstalledPlugins } from "./update-installed.js";

const pluginId = "budget-fixture";
const packageInfo = { name: pluginId, openclaw: { extensions: ["./index.js"] } };
const manifest = { id: pluginId, configSchema: { type: "object" } };
const readVersion = async (dir: string) =>
  JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8")).version;

const getReceipts = useFixtureReceipts(beforeAll, afterAll, "required");
const npmChildSource = String.raw`
import fs from 'node:fs';
import path from 'node:path';
const argv = JSON.parse(process.argv[2]);
const proof = process.argv[3];
const gate = process.argv[4];
const event = (kind) => fs.appendFileSync(proof, JSON.stringify({kind, pid: process.pid, command: argv[0], planning: argv.includes('--package-lock-only'), at: Date.now()}) + '\n');
event('start');
process.on('SIGTERM', () => { event('terminated'); process.exit(143); });
const pkg = ${JSON.stringify({ ...packageInfo, version: "2.0.0" })};
if (argv[0] === 'view' && process.argv[5] === 'first-metadata-miss' && fs.readFileSync(proof, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(e => e.kind === 'start' && e.command === 'view').length === 1) {
  event('unavailable');
  process.stderr.write('E404 fixture metadata unavailable');
  process.exitCode = 1;
} else if (argv[0] === 'view') {
  process.stdout.write(JSON.stringify(pkg));
  event('complete');
} else if (argv[0] === 'install') {
  if (!argv.includes('--package-lock-only')) {
    sendReceipt(gate, 'ready');
    await awaitRelease(gate, 'complete');
  }
  const dir = path.join(process.cwd(), 'node_modules', 'budget-fixture');
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(process.cwd(), 'package-lock.json'), JSON.stringify({lockfileVersion:3, packages:{'':{dependencies:{'budget-fixture':'2.0.0'}},'node_modules/budget-fixture':{version:'2.0.0'}}}));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, 'openclaw.plugin.json'), ${JSON.stringify(JSON.stringify(manifest))});
  fs.writeFileSync(path.join(dir, 'index.js'), 'export default {};\n');
  event('complete');
} else {
  event('unexpected');
  process.stderr.write('Unsupported fixture operation');
  process.exitCode = 2;
}
`;

const fixture = vi.hoisted(() => ({
  child: "",
  events: "",
  signal: AbortSignal.abort(),
  mode: "",
  root: "",
  entrypoint: "",
  calls: [] as { argv: string[]; timeoutMs: number | undefined }[],
}));
vi.mock("../cli/update-cli/shared.js", async (original) => ({
  ...(await original<typeof import("../cli/update-cli/shared.js")>()),
  resolveUpdateRoot: async () => fixture.root,
}));
vi.mock("../daemon/gateway-entrypoint.js", () => ({
  resolveGatewayInstallEntrypoint: async () => fixture.entrypoint,
}));
vi.mock("../process/exec.js", async (original) => {
  const actual = await original<typeof import("../process/exec.js")>();
  return {
    ...actual,
    runCommandWithTimeout: async (argv: string[], options: CommandOptions) => {
      if (argv[0] === "git") {
        return actual.runCommandWithTimeout(argv, options);
      }
      const npmArgs = npmCommandArgs(argv);
      if (!npmArgs) {
        throw new Error(`Unexpected fixture command ${argv[0]}`);
      }
      fixture.calls.push({ argv, timeoutMs: options.timeoutMs });
      const gate = `${fixture.events}.${fixture.calls.length}`;
      const child = [
        process.execPath,
        fixture.child,
        JSON.stringify(npmArgs),
        fixture.events,
        gate,
        fixture.mode,
      ];
      if (npmArgs[0] !== "install" || npmArgs.includes("--package-lock-only")) {
        return actual.runCommandWithTimeout(child, options);
      }
      const receipts = getReceipts();
      const signal = options.signal
        ? AbortSignal.any([options.signal, fixture.signal])
        : fixture.signal;
      signal.throwIfAborted();
      const resumeClock = () => vi.setTimerTickMode("interval");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      signal.addEventListener("abort", resumeClock, { once: true });
      try {
        const command = actual.runCommandWithTimeout(child, { ...options, signal });
        const earlyResult = await Promise.race([receipts.waitFor(gate, "ready"), command]);
        if (!earlyResult && !signal.aborted) {
          const workMs = 1800;
          vi.advanceTimersByTime(workMs);
          if (options.timeoutMs !== undefined && options.timeoutMs <= workMs) {
            resumeClock();
          } else {
            receipts.release(gate, "complete");
          }
        }
        const result = earlyResult ?? (await command);
        const cleanup = readCommandProcessCleanup(result);
        if (cleanup) {
          resumeClock();
          await cleanup;
        }
        if (earlyResult && !signal.aborted) {
          throw new Error("npm install exited before ready");
        }
        return result;
      } finally {
        signal.removeEventListener("abort", resumeClock);
        vi.useRealTimers();
      }
    },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.runIf(process.platform === "linux")(
  "returns the interrupted install after cleanup when canceled during spawn",
  async ({ signal }) => {
    await withPluginState("post-core-budget-cancel", async (state) => {
      fixture.child = await state.writeText(
        "npm-child.mjs",
        fixtureReceiptClientSource(getReceipts().endpoint) +
          'await awaitRelease(process.argv[4], "complete");',
      );
      fixture.events = state.path("events.jsonl");
      fixture.signal = signal;
      const controller = new AbortController();
      const waitForSpawn = execSpawn.waitForCommandSpawn;
      vi.spyOn(execSpawn, "waitForCommandSpawn").mockImplementationOnce(async (...args) => {
        const startTime = await waitForSpawn(...args);
        controller.abort();
        return startTime;
      });
      const result = await runInstallCommand(expectedNpmCommand(["install"]), {
        signal: controller.signal,
      });
      expect(result.termination).toBe("signal");
      expect(["cooperative", "forced"]).toContain(result.cleanup);
      expect(result.pid).toBeTypeOf("number");
      expect(isPidAlive(result.pid!)).toBe(false);
    });
  },
);

it.for([
  "ordinary",
  "larger-explicit",
  "explicit-expiry",
  "direct-omission",
  "direct-fallback",
  "finalize-ordinary",
  "finalize-larger-explicit",
  "finalize-explicit-expiry",
] as const)("%s", async (scenario, { signal }) => {
  await withPluginState(`post-core-budget-${scenario}`, async (state) => {
    fixture.child = await state.writeText(
      "npm-child.mjs",
      fixtureReceiptClientSource(getReceipts().endpoint) + npmChildSource,
    );
    fixture.events = state.path("events.jsonl");
    fixture.calls = [];
    const allowance = 1000;
    fixture.signal = signal;
    fixture.mode = scenario === "direct-fallback" ? "first-metadata-miss" : "";
    const direct = scenario.startsWith("direct-");
    const finalize = scenario.startsWith("finalize-");
    const expires = scenario.endsWith("explicit-expiry");
    const larger = scenario.endsWith("larger-explicit");
    const report = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
    vi.stubEnv("NPM_CONFIG_GLOBALCONFIG", await state.writeText("global-npmrc", ""));
    const oldPath = state.statePath("extensions", pluginId);
    await state.writeJson("extensions/budget-fixture/package.json", {
      ...packageInfo,
      version: "1.0.0",
    });
    await state.writeJson("extensions/budget-fixture/openclaw.plugin.json", manifest);
    await state.writeText("extensions/budget-fixture/index.js", "export default {};\n");
    await state.writeJson(
      path.relative(state.stateDir, path.join(state.workspaceDir, "package.json")),
      { name: "openclaw", version: "2026.9.4" },
    );
    const records = {
      [pluginId]: {
        source: "npm" as const,
        spec: "budget-fixture@latest",
        version: "1.0.0",
        installPath: oldPath,
      },
    };
    const cfg = {
      plugins: {
        enabled: true,
        allow: [pluginId],
        entries: { [pluginId]: { enabled: true } },
      },
    };
    await state.writeConfig(cfg);
    await seedInstalledPluginIndex(records, { config: cfg, env: state.env });
    const explicit = larger
      ? String((allowance * 3) / 1000)
      : expires
        ? String(allowance / 1000)
        : undefined;
    if (finalize) {
      fixture.root = state.workspaceDir;
      await useUpdateControl(state);
      fixture.entrypoint = await state.writeText(
        "doctor.cjs",
        `const fs = require('node:fs');
const event = kind => fs.appendFileSync(${JSON.stringify(fixture.events)}, JSON.stringify({kind, pid:process.pid, command:process.argv[2], at:Date.now()}) + '\\n');
event('start');
if (process.argv[2] === 'doctor' && process.argv.includes('--lint')) {
  process.stdout.write(JSON.stringify({ok:true, checksRun:1, checksSkipped:0, findings:[]}));
} else if (process.argv[2] !== 'doctor' && process.argv[2] !== 'config') {
  throw new Error('Unexpected fixture command');
}
event('complete');\n`,
      );
      const setupLifecycle = new UpdateFinalizationLifecycle(false, undefined, () => {});
      // oxlint-disable-next-line typescript/unbound-method -- Capture before spying; every call supplies the lifecycle instance via .call.
      const budget = UpdateFinalizationLifecycle.prototype.budget;
      vi.spyOn(UpdateFinalizationLifecycle.prototype, "budget").mockImplementation(function (
        this: UpdateFinalizationLifecycle,
        phase,
      ) {
        if (phase !== "plugins") {
          return budget.call(setupLifecycle, phase);
        }
        return explicit === undefined ? allowance : budget.call(this, phase);
      });
      await updateFinalizeCommand({
        json: true,
        yes: true,
        timeout: explicit,
        acceptCapabilities: true,
        deferCompletionCache: true,
      });
    }
    const directResult = direct
      ? await updateNpmInstalledPlugins({
          config: { ...cfg, plugins: { ...cfg.plugins, installs: records } },
          ...(scenario === "direct-fallback" ? { timeoutMs: allowance, workTimeoutMs: null } : {}),
          onCapabilityConsent: acceptCapabilities,
        })
      : undefined;
    const convergence =
      direct || finalize
        ? undefined
        : await convergePostCoreUpdatePlugins({
            root: state.workspaceDir,
            channel: "stable",
            requestedChannel: null,
            opts: { json: true, timeout: explicit, acceptCapabilities: true },
            timeoutMs: larger ? allowance * 3 : allowance,
          });
    const events: Array<{ kind: string; pid: number; command: string; planning: boolean }> = (
      await fs.readFile(fixture.events, "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const outcomes = directResult?.outcomes ?? convergence?.pluginUpdate.npm?.outcomes ?? [];
    const pids = [...new Set<number>(events.map((e) => e.pid))];
    const alive = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    const persisted = direct ? {} : await loadInstalledPluginIndexInstallRecords();
    const installedPath = direct
      ? directResult?.config.plugins?.installs?.[pluginId]?.installPath
      : persisted[pluginId]?.installPath;
    const installedVersion = installedPath ? await readVersion(installedPath) : undefined;
    expect(alive).toEqual([]);
    const expectedOutcome = expect.objectContaining({
      pluginId,
      status: expires ? "error" : "updated",
      ...(expires ? { message: expect.stringContaining("timeout") } : {}),
    });
    if (finalize) {
      expect(report).toHaveBeenCalledOnce();
      expect(report.mock.lastCall?.[0]).toMatchObject({
        mode: "finalize",
        postUpdate: { plugins: { npm: { outcomes: expect.arrayContaining([expectedOutcome]) } } },
      });
      expect(events.some((e) => e.kind === "complete" && e.command === "doctor")).toBe(true);
      expect(events.some((e) => e.kind === "complete" && e.command === "config")).toBe(true);
    } else {
      expect(outcomes).toEqual(expect.arrayContaining([expectedOutcome]));
    }
    expect(installedVersion).toBe(expires ? "1.0.0" : "2.0.0");
    expect(
      events.some((e) => e.kind === "complete" && e.command === "install" && !e.planning),
    ).toBe(!expires);
    if (expires) {
      expect(await readVersion(oldPath)).toBe("1.0.0");
    }
    const callsFor = (command: string) =>
      fixture.calls.filter(
        (call) =>
          npmCommandArgs(call.argv)?.[0] === command &&
          (command !== "install" || !call.argv.includes("--package-lock-only")),
      );
    const metadataCalls = callsFor("view");
    expect(metadataCalls.length).toBeGreaterThan(0);
    expect(metadataCalls.every((call) => Number.isFinite(call.timeoutMs))).toBe(true);
    const workCalls = callsFor("install");
    expect(workCalls.length).toBeGreaterThan(0);
    expect(
      workCalls.every(
        (call) => call.timeoutMs === (explicit ? Number(explicit) * 1000 : undefined),
      ),
    ).toBe(true);
    if (scenario === "direct-fallback") {
      expect(events.some((event) => event.kind === "unavailable")).toBe(true);
    }
  });
});
