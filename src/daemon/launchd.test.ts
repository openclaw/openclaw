await vi.hoisted(() => import("./launchd-ancestry.test-support.js"));
import "./launchd-fs.mocks.test-support.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import nodePath from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_VITEST_TEST_TIMEOUT_MS } from "../../test/vitest/vitest.timeouts.js";
import {
  normalizeStateDirEnv,
  resolveConfigPathCandidate,
  resolveStateDir,
} from "../config/paths.js";
import { loadGlobalRuntimeDotEnvFilesCore } from "../infra/dotenv-global-core.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import type { PortListener } from "../infra/ports-types.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { writeLauncher } from "../update/launcher.js";
import {
  ENV,
  DOMAIN,
  SERVICE_ID,
  GUI_UNAVAILABLE,
  setLaunchAgentPlist,
  setGatewayPlist,
  setRemovalLaunchAgent,
  launchdRestartHandoffState,
  launchdSystemState,
  cleanStaleGatewayProcessesSync,
  nativeListenerMembership,
  launchctlSpawnSync,
  inspectPortUsage,
  probePortUsage,
  formatPortDiagnostics,
  resolveGatewayServiceProbeHosts,
  setLegacyGatewayLaunchAgentPlist,
  installLaunchAgent,
  isPidDefinitelyDead,
} from "./launchd-ancestry.test-support.js";
import * as currentService from "./launchd-current-service.js";
import { LAUNCH_AGENT_ENV_FILE_HEADER } from "./launchd-env-wrapper.js";
import * as launchdExec from "./launchd-exec.js";
import {
  installLaunchAgent as installNativeLaunchAgent,
  stageLaunchAgent,
} from "./launchd-install.js";
import {
  capturePassThroughOutput,
  captureOutput,
  createDefaultLaunchdEnv,
  createLaunchdEnvWithGatewayPort,
  defaultLaunchAgentFixture,
  launchAgentControlFixture,
  defaultProgramArguments,
} from "./launchd-install.test-support.js";
import { isLaunchAgentOperatorDisabled } from "./launchd-operator-disable.js";
import {
  decodeLaunchdPlistMetadata,
  LAUNCH_AGENT_ENV_WRAPPER_SHELL,
  retargetLaunchAgentPlist,
} from "./launchd-plist.js";
import * as launchdRuntime from "./launchd-runtime.js";
import {
  captureLaunchAgentInstallFiles,
  resolveLaunchAgentEnvFilePath,
  resolveLaunchAgentEnvWrapperPath,
  resolveLaunchAgentPlistPath,
} from "./launchd-service-files.js";
import { launchdTestState as state } from "./launchd-state.test-support.js";
import {
  isLaunchAgentEnabled,
  readLaunchAgentProgramArguments,
  repairLaunchAgentBootstrap,
  restartLaunchAgent,
  startLaunchAgent,
  stopLaunchAgent,
  uninstallLaunchAgent,
} from "./launchd.js";
import { buildServiceEnvironment } from "./service-env.js";
import { ServiceOwnershipRefusalError } from "./service-inspection-error.js";
import { publishServiceFile } from "./service-stage.js";
import { standaloneManifestFixture } from "./standalone-manifest.test-support.js";

const ENV_FILE = "/Users/test/.openclaw/service-env/ai.openclaw.gateway.env";
const WRAPPER = "/Users/test/.openclaw/service-env/ai.openclaw.gateway-env-wrapper.sh";
const PLIST = resolveLaunchAgentPlistPath(ENV);
const PREVIOUS_ARGS = ["/previous/node", "/previous/openclaw.mjs", "gateway"];
const WRAPPED_ARGS = [
  LAUNCH_AGENT_ENV_WRAPPER_SHELL,
  WRAPPER,
  ENV_FILE,
  ...defaultProgramArguments,
];
const BOOTSTRAP_EXISTS =
  "Could not bootstrap service: 5: Input/output error: already exists in domain for gui/501";
const BOOTSTRAP_PROGRESS = "Bootstrap failed: 37: Operation already in progress";
const { scheduleDetachedLaunchdRestartHandoff: handoff } = launchdRestartHandoffState;

function install(overrides?: Parameters<typeof defaultLaunchAgentFixture>[1]) {
  return installLaunchAgent(defaultLaunchAgentFixture(ENV, overrides));
}

async function repairDirectGateway() {
  const programArguments = PREVIOUS_ARGS.with(1, "/previous/openclaw-launcher.mjs");
  const files = await captureLaunchAgentInstallFiles(ENV);
  const original = expectDefined(files.originals.get(PLIST)?.snapshot, "saved LaunchAgent");
  const args = { ...defaultLaunchAgentFixture(ENV), programArguments };
  return installNativeLaunchAgent(args, {
    files,
    stage: async () => {
      await publishServiceFile({
        filePath: PLIST,
        contents: await retargetLaunchAgentPlist(original.contents, programArguments),
        mode: original.mode,
        definitionTransaction: files.hooks,
      });
    },
    commitPin: vi.fn(),
  });
}

function control(overrides?: Parameters<typeof launchAgentControlFixture>[1]) {
  return launchAgentControlFixture(ENV, overrides);
}

function expectCommands(commands: string) {
  expect(launchctlCommandNames()).toEqual(commands ? commands.split(" ") : []);
}

function expectProtectedCleanup(port: number) {
  expect(cleanStaleGatewayProcessesSync).toHaveBeenCalledWith(
    port,
    expect.objectContaining({ resolveProtectedPid: expect.any(Function) }),
  );
}

function readPlistProgramArgumentStrings(plist: string): string[] {
  const match = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/i);
  return Array.from((match?.[1] ?? "").matchAll(/<string>([\s\S]*?)<\/string>/gi)).map(
    (item) => item[1] ?? "",
  );
}

function mockPort(port: number, status: "free" | "busy", listeners: PortListener[] = []) {
  inspectPortUsage.mockResolvedValue({ port, status, listeners, hints: [] });
}

async function runWithFakeTimers<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    let settled = false;
    const pending = run();
    const markSettled = () => {
      settled = true;
    };
    void pending.then(markSettled, markSettled);
    await vi.waitFor(
      async () => {
        await vi.runAllTimersAsync();
        expect(settled).toBe(true);
      },
      { timeout: DEFAULT_VITEST_TEST_TIMEOUT_MS - 1000 },
    );
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

function launchctlCommandNames(): string[] {
  return state.launchctlCalls.map(([command]) => command ?? "");
}

function createSystemOwnershipError(status: "loaded" | "unverifiable" = "loaded"): Error {
  const details = {
    unverifiable: { operation: "launchctl", detail: "permission denied" },
    loaded: {},
  };
  const message = `system ownership blocked: ${status}`;
  return Object.assign(new ServiceOwnershipRefusalError("launchd-system-owned", message), {
    code: "SYSTEM_LAUNCH_DAEMON_OWNERSHIP",
    ownership: { status, serviceTarget: "system/ai.openclaw.gateway", ...details[status] },
  });
}

describe("launchd bootstrap repair", () => {
  it.each([
    ["loaded", "system-launchdaemon-conflict"],
    ["unverifiable", "system-launchdaemon-unverifiable"],
  ] as const)(
    "returns typed %s system ownership failures before rewriting",
    async (status, expected) => {
      launchdSystemState.assertNoSystemLaunchDaemonOwnership.mockRejectedValueOnce(
        createSystemOwnershipError(status),
      );

      const repair = await repairLaunchAgentBootstrap({ env: ENV });

      expect(repair).toEqual({
        ok: false,
        status: expected,
        detail: `system ownership blocked: ${status}`,
      });
      expect(state.fileWrites).toEqual([]);
      expect(state.launchctlCalls).toEqual([]);
    },
  );

  it("migrates inline secrets before making an existing plist readable", async () => {
    const warn = vi.fn();
    const secret = "legacy-secret";
    state.files.set(WRAPPER, "custom wrapper");
    setGatewayPlist(defaultProgramArguments, { OPENAI_API_KEY: secret });
    state.fileModes.set(PLIST, 0o600);

    await expect(repairLaunchAgentBootstrap({ env: ENV, warn })).resolves.toEqual({
      ok: true,
      status: "repaired",
    });
    expect(launchctlCommandNames()).toEqual(expect.arrayContaining(["enable", "bootstrap"]));
    expect(launchctlCommandNames().indexOf("enable")).toBeLessThan(
      launchctlCommandNames().indexOf("bootstrap"),
    );
    expect(launchctlCommandNames()).not.toContain("kickstart");

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("custom behavior"));
    expect(state.files.get(PLIST)).not.toContain(secret);
    expect(state.fileModes.get(PLIST)).toBe(0o644);
    expect(state.files.get(ENV_FILE)).toContain(secret);
  });

  it("starts an unloaded demand-only job without opting it into login startup or respawn", async () => {
    setLegacyGatewayLaunchAgentPlist(PLIST, [
      "<key>RunAtLoad</key><false/>",
      "<key>KeepAlive</key><false/>",
    ]);
    Object.assign(state, {
      serviceLoaded: false,
      serviceRunning: false,
      bootstrapStartsService: false,
    });
    await expect(repairLaunchAgentBootstrap({ env: ENV })).resolves.toMatchObject({ ok: true });
    expect(state.serviceRunning).toBe(true);
    await expect(decodeLaunchdPlistMetadata(await fs.readFile(PLIST))).resolves.toMatchObject({
      RunAtLoad: false,
      KeepAlive: false,
    });
  });

  const repaired = { ok: true, status: "already-loaded" } as const;
  const missingDomain = "Could not find domain for user gui: 999999";
  const kickstartDenied = "launchctl kickstart failed: permission denied";
  it.each<[string, Partial<typeof state>, Awaited<ReturnType<typeof repairLaunchAgentBootstrap>>]>([
    [BOOTSTRAP_PROGRESS, { bootstrapCode: 37 }, repaired],
    [BOOTSTRAP_EXISTS, { serviceRunning: false }, repaired],
    [
      BOOTSTRAP_EXISTS,
      { bootstrapTermination: "timeout", serviceRunning: false },
      { ok: false, status: "bootstrap-failed", detail: BOOTSTRAP_EXISTS },
    ],
    [
      missingDomain,
      {},
      { ok: false, status: "gui-session-unavailable", detail: missingDomain, domain: DOMAIN },
    ],
    [
      BOOTSTRAP_PROGRESS,
      {
        bootstrapCode: 37,
        serviceRunning: false,
        kickstartError: kickstartDenied,
        kickstartFailuresRemaining: 1,
      },
      { ok: false, status: "kickstart-failed", detail: kickstartDenied },
    ],
  ])("classifies repair result for %s (%j)", async (detail, overrides, expected) => {
    Object.assign(state, { bootstrapError: detail }, overrides);
    const needsKickstart = !state.serviceRunning && state.bootstrapTermination === "exit";
    await expect(repairLaunchAgentBootstrap({ env: ENV })).resolves.toEqual(expected);
    expect(state.launchctlCalls.filter((call) => call[0] === "kickstart")).toEqual(
      needsKickstart ? [["kickstart", SERVICE_ID]] : [],
    );
  });
});

describe("launchd uninstall", () => {
  beforeEach(() => setRemovalLaunchAgent());

  it.each([
    "app",
    "tunnel",
    "caller node marker",
    "other profile",
    "other state",
    "inherited state",
    "unreadable",
    "foreign loaded",
    "Program override",
    "runtime env",
    "dependency command",
    "bun cwd foreign",
    "bun cwd owned",
    "lexical selector",
    "lexical entrypoint",
    "bun filesystem owned",
    "bun filesystem foreign",
    "standalone",
    "resident",
    "edited resident",
    "dangling symlink",
    "unverifiable job",
    "owned",
    "absent",
  ])("only removes its own Gateway (%s)", async (kind) => {
    const profile =
      kind === "app" || kind === "caller node marker"
        ? "mac"
        : kind === "tunnel"
          ? "ssh-tunnel"
          : "work";
    const resident = kind === "resident" || kind === "edited resident";
    const env = {
      HOME: resident ? state.fsRoot : ENV.HOME,
      OPENCLAW_PROFILE: profile,
      ...(kind === "lexical selector"
        ? { OPENCLAW_STATE_DIR: nodePath.join(state.fsRoot, "other", "work") }
        : {}),
      ...(kind === "caller node marker" ? { OPENCLAW_SERVICE_KIND: "node" } : {}),
    };
    const label = "ai.openclaw." + profile;
    const plistPath = resolveLaunchAgentPlistPath(env);
    const root = nodePath.join(state.fsRoot, "package");
    const entry =
      kind === "dependency command"
        ? nodePath.join(root, "node_modules", "other-tool", "cli.js")
        : nodePath.join(root, "openclaw.mjs");
    const bunCwd = kind === "bun cwd foreign" || kind === "bun cwd owned";
    const bunFilesystem = kind === "bun filesystem owned" || kind === "bun filesystem foreign";
    const worker = nodePath.join(state.fsRoot, "worker");
    const standalone = nodePath.join(state.fsRoot, "standalone", "bun");
    const prefix = nodePath.join(state.fsRoot, ".openclaw", "git-install");
    const launcher = nodePath.join(prefix, "openclaw-launcher.mjs");
    const args =
      kind === "app" || kind === "caller node marker"
        ? ["/Applications/OpenClaw.app/Contents/MacOS/OpenClaw"]
        : kind === "tunnel"
          ? ["/usr/bin/ssh", "-N", "gateway.example"]
          : kind === "standalone"
            ? [standalone, "gateway"]
            : resident
              ? ["/usr/bin/node", launcher, "gateway"]
              : bunCwd
                ? [
                    "/usr/bin/bun",
                    "--cwd",
                    kind === "bun cwd owned" ? root : worker,
                    "./dist/index.js",
                    "gateway",
                  ]
                : kind === "lexical entrypoint" || bunFilesystem
                  ? [
                      bunFilesystem ? "/usr/bin/bun" : "/usr/bin/node",
                      "link/../dist/index.js",
                      "gateway",
                    ]
                  : [
                      "/usr/bin/node",
                      ...(kind === "runtime env" ? ["--env-file=/other/env"] : []),
                      entry,
                      "gateway",
                    ];
    setRemovalLaunchAgent(env, label, args, {
      HOME: env.HOME!,
      OPENCLAW_PROFILE: kind === "other profile" ? "other" : profile,
      ...(kind === "other state" ? { OPENCLAW_STATE_DIR: "/other/state" } : {}),
      ...(kind === "lexical selector" ? { OPENCLAW_STATE_DIR: "link/../work" } : {}),
    });
    if (bunCwd || kind === "lexical entrypoint" || bunFilesystem) {
      for (const [directory, name] of [
        [root, "openclaw"],
        [worker, "worker"],
      ] as const) {
        fsSync.mkdirSync(nodePath.join(directory, "dist"), { recursive: true });
        fsSync.writeFileSync(nodePath.join(directory, "package.json"), JSON.stringify({ name }));
        fsSync.writeFileSync(nodePath.join(directory, "dist", "index.js"), "");
      }
    }
    if (kind === "lexical entrypoint" || bunFilesystem) {
      const targetRoot = kind === "bun filesystem foreign" ? worker : root;
      const launchRoot = kind === "bun filesystem foreign" ? root : worker;
      fsSync.mkdirSync(nodePath.join(targetRoot, "child"), { recursive: true });
      fsSync.symlinkSync(
        nodePath.join(targetRoot, "child"),
        nodePath.join(launchRoot, "link"),
        "dir",
      );
    }
    if (kind === "lexical selector") {
      const target = nodePath.join(state.fsRoot, "other", "child");
      for (const directory of [target, nodePath.join(root, "work"), env.OPENCLAW_STATE_DIR!]) {
        fsSync.mkdirSync(directory, { recursive: true });
      }
      fsSync.symlinkSync(target, nodePath.join(root, "link"), "dir");
      const startupEnv = { HOME: env.HOME!, OPENCLAW_STATE_DIR: "link/../work" };
      withUserPathBaseDirectory(root, () => normalizeStateDirEnv(startupEnv));
      expect(startupEnv.OPENCLAW_STATE_DIR).toBe(nodePath.join(root, "work"));
    }
    if (bunCwd || kind === "lexical selector" || kind === "lexical entrypoint" || bunFilesystem) {
      const workingDirectory =
        kind === "bun cwd owned" || kind === "lexical entrypoint" || kind === "bun filesystem owned"
          ? worker
          : root;
      state.files.set(
        plistPath,
        state.files
          .get(plistPath)!
          .replace(
            "<key>ProgramArguments</key>",
            `<key>WorkingDirectory</key><string>${workingDirectory}</string><key>ProgramArguments</key>`,
          ),
      );
      state.printOutput += `\nworking directory = ${workingDirectory}`;
    }
    if (kind === "dependency command") {
      fsSync.mkdirSync(nodePath.dirname(entry), { recursive: true });
      fsSync.writeFileSync(
        nodePath.join(nodePath.dirname(entry), "package.json"),
        JSON.stringify({ name: "other-tool" }),
      );
      fsSync.writeFileSync(entry, "");
    }
    if (kind === "standalone") {
      fsSync.mkdirSync(nodePath.dirname(standalone), { recursive: true });
      fsSync.writeFileSync(standalone, "");
      fsSync.writeFileSync(
        nodePath.join(nodePath.dirname(standalone), "manifest.json"),
        JSON.stringify(standaloneManifestFixture("aot", "bun", "2026.10.25", "1.4.4")),
      );
    }
    if (resident) {
      const release = nodePath.join(prefix, "releases", "current", "openclaw");
      fsSync.mkdirSync(nodePath.join(release, "dist"), { recursive: true });
      fsSync.writeFileSync(
        nodePath.join(release, "package.json"),
        JSON.stringify({ name: "openclaw", type: "module" }),
      );
      fsSync.writeFileSync(nodePath.join(release, "dist", "index.js"), "");
      fsSync.symlinkSync(release, nodePath.join(prefix, "openclaw"), "junction");
      await writeLauncher(prefix);
      if (kind === "edited resident") {
        state.files.set(launcher, "#!/usr/bin/env node\nprocess.exit(0);\n");
      }
      fsSync.writeFileSync(launcher, state.files.get(launcher)!);
    }
    if (kind === "unreadable") {
      state.files.set(plistPath, "not a plist");
    }
    if (kind === "dangling symlink" || kind === "absent") {
      state.serviceLoaded = false;
      state.serviceRunning = false;
      if (kind === "dangling symlink") {
        state.files.set(plistPath, "dangling-launchagent-symlink");
      } else {
        state.files.delete(plistPath);
      }
    }
    if (kind === "inherited state") {
      state.printOutput += "\ninherited environment = {\n\tOPENCLAW_STATE_DIR => /other/state\n}";
    }
    if (kind === "foreign loaded") {
      state.printOutput = state.printOutput.replace(
        "program = /usr/bin/node",
        "program = /usr/bin/ssh",
      );
    }
    if (kind === "Program override") {
      state.files.set(
        plistPath,
        state.files
          .get(plistPath)!
          .replace(
            "<key>ProgramArguments</key>",
            "<key>Program</key><string>/usr/bin/ssh</string><key>ProgramArguments</key>",
          ),
      );
    }
    const execute = launchdExec.execLaunchctl;
    using launchctl =
      kind === "unverifiable job" ? vi.spyOn(launchdExec, "execLaunchctl") : undefined;
    if (launchctl) {
      let prints = 0;
      launchctl.mockImplementation(async (launchctlArgs, ...rest) => {
        if (launchctlArgs[0] === "print" && ++prints === 2) {
          return { code: 1, stdout: "", stderr: "inspection denied", termination: "exit" };
        }
        return execute(launchctlArgs, ...rest);
      });
    }
    const before = {
      plist: state.files.get(plistPath),
      loaded: state.serviceLoaded,
      running: state.serviceRunning,
    };
    const removal = uninstallLaunchAgent(launchAgentControlFixture(env));
    if (
      [
        "owned",
        "bun cwd owned",
        "bun filesystem owned",
        "standalone",
        "resident",
        "absent",
      ].includes(kind)
    ) {
      await removal;
      expect(state.serviceLoaded).toBe(false);
      expect(state.files.has(plistPath)).toBe(false);
    } else {
      await expect(removal).rejects.toThrow("LaunchAgent was left unchanged");
      expect(state.serviceLoaded).toBe(before.loaded);
      expect(state.serviceRunning).toBe(before.running);
      expect(state.files.get(plistPath)).toBe(before.plist);
      expect(state.launchctlCalls.some((call) => call[0] === "bootout")).toBe(false);
    }
  });

  it.each([
    "redirected",
    "pinned",
    "matching",
    "matching custom",
    "fallback",
    "unreadable",
    "reselected",
    "restored fallback",
    "bun automatic selector",
    "bun automatic pinned",
    "bun automatic unrelated",
    "bun automatic profile",
    "bun automatic home",
    "bun automatic disabled",
    "bun automatic flag value",
    "bun automatic local",
    "bun automatic mode",
    "bun automatic options",
  ] as const)("respects trusted dotenv selection before removal (%s)", async (kind) => {
    const home = state.fsRoot;
    const bun = kind.startsWith("bun automatic");
    const workingDirectory = nodePath.join(home, "package");
    const profile = kind === "fallback" || kind === "restored fallback" ? "default" : "work";
    const initialStateDir = nodePath.join(
      home,
      profile === "default" ? ".openclaw" : ".openclaw-work",
    );
    const stateDir = kind === "reselected" ? nodePath.join(home, "selected") : initialStateDir;
    const canonicalConfig = nodePath.join(stateDir, "openclaw.json");
    const otherConfig = nodePath.join(home, "other.json");
    const customConfig = nodePath.join(home, "custom", "openclaw.json");
    const foreignState = nodePath.join(home, "foreign");
    const custom = kind === "matching custom" || kind === "restored fallback";
    const environment = {
      HOME: home,
      OPENCLAW_PROFILE: profile,
      ...(kind === "reselected" || kind === "restored fallback"
        ? {}
        : { OPENCLAW_STATE_DIR: stateDir }),
      ...(["pinned", "bun automatic pinned", "bun automatic home"].includes(kind)
        ? { OPENCLAW_CONFIG_PATH: canonicalConfig }
        : {}),
      ...(kind === "bun automatic mode" ? { NODE_ENV: "production" } : {}),
      ...(kind === "bun automatic options"
        ? { BUN_OPTIONS: `--cwd ${nodePath.join(home, "other-runtime")}` }
        : {}),
    };
    const env = {
      ...environment,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: custom ? customConfig : canonicalConfig,
    };
    const label = profile === "default" ? "ai.openclaw.gateway" : "ai.openclaw.work";
    const plistPath = resolveLaunchAgentPlistPath(env);
    let plist = setRemovalLaunchAgent(
      env,
      label,
      bun
        ? [
            "/usr/bin/bun",
            ...(kind === "bun automatic disabled"
              ? ["--cwd", workingDirectory, "--no-env-file"]
              : kind === "bun automatic flag value"
                ? ["--title", "--no-env-file"]
                : []),
            nodePath.join(workingDirectory, "openclaw.mjs"),
            ...(kind === "bun automatic profile" ? ["--profile", "work"] : []),
            "gateway",
          ]
        : undefined,
      environment,
    );
    if (bun) {
      plist = plist.replace(
        "<key>ProgramArguments</key>",
        `<key>WorkingDirectory</key><string>${workingDirectory}</string><key>ProgramArguments</key>`,
      );
      state.files.set(plistPath, plist);
      state.printOutput += `\nworking directory = ${workingDirectory}`;
    }
    const stateEnvPath = nodePath.join(initialStateDir, ".env");
    const fallbackEnvPath = nodePath.join(home, ".config", "openclaw", "gateway.env");
    const filePath = bun
      ? nodePath.join(
          kind === "bun automatic options"
            ? nodePath.join(home, "other-runtime")
            : workingDirectory,
          kind === "bun automatic local"
            ? ".env.local"
            : kind === "bun automatic mode"
              ? ".env.production.local"
              : ".env",
        )
      : kind === "fallback"
        ? fallbackEnvPath
        : stateEnvPath;
    const writeDotenv = (pathname: string, contents: string) => {
      fsSync.mkdirSync(nodePath.dirname(pathname), { recursive: true });
      fsSync.writeFileSync(pathname, contents);
      state.files.set(pathname, contents);
    };
    if (kind === "unreadable") {
      fsSync.mkdirSync(filePath, { recursive: true });
      state.dirs.add(filePath);
    } else {
      writeDotenv(
        filePath,
        kind === "bun automatic unrelated"
          ? "TEST_UNRELATED=fixture\nhome=ignored\nPREFIX=/ordinary/prefix\n"
          : kind === "bun automatic home"
            ? "OPENCLAW_HOME=" + nodePath.join(home, "other-home") + "\n"
            : kind === "reselected"
              ? "OPENCLAW_STATE_DIR=" + stateDir + "\n"
              : "OPENCLAW_CONFIG_PATH=" +
                (custom ? customConfig : kind === "matching" ? canonicalConfig : otherConfig) +
                "\n",
      );
    }
    if (kind === "reselected") {
      writeDotenv(nodePath.join(stateDir, ".env"), "OPENCLAW_CONFIG_PATH=" + otherConfig + "\n");
    }
    if (kind === "restored fallback") {
      writeDotenv(fallbackEnvPath, "OPENCLAW_STATE_DIR=" + initialStateDir + "\n");
      writeDotenv(
        nodePath.join(home, "custom", ".env"),
        "OPENCLAW_STATE_DIR=" + foreignState + "\n",
      );
    }
    const startupEnv: NodeJS.ProcessEnv = { ...environment };
    const loaded = loadGlobalRuntimeDotEnvFilesCore({ env: startupEnv, stateEnvPath });
    if (kind === "reselected") {
      loadGlobalRuntimeDotEnvFilesCore({
        env: startupEnv,
        stateEnvPath: nodePath.join(stateDir, ".env"),
      });
    }
    if (kind === "restored fallback") {
      for (const key of loaded.gatewayEnvAppliedKeys) {
        delete startupEnv[key];
      }
      loadGlobalRuntimeDotEnvFilesCore({
        env: startupEnv,
        stateEnvPath,
        additionalEnvPaths: [nodePath.join(home, "custom", ".env")],
      });
    }
    expect(resolveConfigPathCandidate(startupEnv, () => home)).toBe(
      custom
        ? customConfig
        : ["redirected", "fallback", "reselected"].includes(kind)
          ? otherConfig
          : canonicalConfig,
    );
    expect(resolveStateDir(startupEnv, () => home)).toBe(
      kind === "restored fallback" ? foreignState : stateDir,
    );

    const removal = uninstallLaunchAgent(launchAgentControlFixture(env));
    if (
      [
        "pinned",
        "matching",
        "matching custom",
        "bun automatic pinned",
        "bun automatic unrelated",
        "bun automatic disabled",
      ].includes(kind)
    ) {
      await removal;
      expect(state.serviceLoaded).toBe(false);
      expect(state.files.has(plistPath)).toBe(false);
    } else {
      await expect(removal).rejects.toThrow("LaunchAgent was left unchanged");
      expect(state.serviceLoaded).toBe(true);
      expect(state.serviceRunning).toBe(true);
      expect(state.files.get(plistPath)).toBe(plist);
      expect(state.launchctlCalls.some((call) => call[0] === "bootout")).toBe(false);
    }
  });

  it.each(["saved", "loaded"] as const)(
    "preserves a worker hidden by Program and wrapper-looking argv (%s)",
    async (source) => {
      const args = [
        LAUNCH_AGENT_ENV_WRAPPER_SHELL,
        WRAPPER,
        ENV_FILE,
        "/usr/bin/node",
        nodePath.join(state.fsRoot, "package", "openclaw.mjs"),
        "gateway",
      ];
      const plist = setRemovalLaunchAgent(ENV, "ai.openclaw.gateway", args).replace(
        "<key>ProgramArguments</key>",
        "<key>Program</key><string>/usr/bin/node</string><key>ProgramArguments</key>",
      );
      const worker = "setInterval(() => {}, 1000);\n";
      state.files.set(WRAPPER, worker);
      state.files.set(ENV_FILE, LAUNCH_AGENT_ENV_FILE_HEADER + "\n");
      state.printOutput = state.printOutput.replace(
        "program = " + LAUNCH_AGENT_ENV_WRAPPER_SHELL,
        "program = /usr/bin/node",
      );
      if (source === "saved") {
        state.files.set(PLIST, plist);
      } else {
        state.files.delete(PLIST);
      }

      await expect
        .soft(uninstallLaunchAgent(control()))
        .rejects.toThrow("LaunchAgent was left unchanged");
      expect({
        loaded: state.serviceLoaded,
        running: state.serviceRunning,
        plist: state.files.get(PLIST),
        worker: state.files.get(WRAPPER),
        environment: state.files.get(ENV_FILE),
        bootout: state.launchctlCalls.some((call) => call[0] === "bootout"),
      }).toEqual({
        loaded: true,
        running: true,
        plist: source === "saved" ? plist : undefined,
        worker,
        environment: LAUNCH_AGENT_ENV_FILE_HEADER + "\n",
        bootout: false,
      });
    },
  );

  it.each(["generated", "explicit", "edited", "program override", "kept"] as const)(
    "only removes its own Gateway through an installed %s wrapper",
    async (kind) => {
      const entry = nodePath.join(state.fsRoot, "package", "openclaw.mjs");
      const custom = nodePath.join(state.fsRoot, "openclaw-doppler");
      fsSync.writeFileSync(custom, '#!/bin/sh\nexec openclaw "$@"\n', { mode: 0o755 });
      state.files.delete(PLIST);
      state.printOutput = "";
      state.serviceLoaded = false;
      state.serviceRunning = false;
      await installNativeLaunchAgent({
        ...defaultLaunchAgentFixture(ENV),
        programArguments:
          kind === "explicit" ? [custom, "gateway"] : ["/usr/bin/node", entry, "gateway"],
        environment: buildServiceEnvironment({
          env: { ...ENV, ...(kind === "explicit" ? { OPENCLAW_WRAPPER: custom } : {}) },
          platform: "darwin",
          runtime: "node",
          port: 18789,
        }),
      });
      const replacement = "export CUSTOM='keep'\n";
      if (kind === "program override") {
        state.files.set(ENV_FILE, replacement);
        const args = ["ignored-argv-zero", ENV_FILE, "/usr/bin/node", entry, "gateway"];
        const plist = setRemovalLaunchAgent(ENV, "ai.openclaw.gateway", args).replace(
          "<key>ProgramArguments</key>",
          "<key>Program</key><string>" + WRAPPER + "</string><key>ProgramArguments</key>",
        );
        state.files.set(PLIST, plist);
        state.printOutput = state.printOutput.replace(
          "program = ignored-argv-zero",
          "program = " + WRAPPER,
        );
      }
      const before = state.files.get(PLIST);
      if (kind === "edited") {
        state.files.set(WRAPPER, "#!/bin/sh\nexec /usr/bin/ssh -N gateway.example\n");
        await expect(uninstallLaunchAgent(control())).rejects.toThrow(
          "LaunchAgent was left unchanged",
        );
        expect(state.serviceLoaded).toBe(true);
        expect(state.files.get(PLIST)).toBe(before);
        expect(state.launchctlCalls.some((call) => call[0] === "bootout")).toBe(false);
      } else {
        const keepEnvironment = kind === "kept";
        const wrapper = expectDefined(state.files.get(WRAPPER), "installed wrapper");
        const generated = expectDefined(state.files.get(ENV_FILE), "installed environment file");
        await uninstallLaunchAgent({ ...control(), keepEnvironment });
        expect(state.serviceLoaded).toBe(false);
        expect(state.files.has(PLIST)).toBe(false);
        expect(state.files.get(WRAPPER)).toBe(keepEnvironment ? wrapper : undefined);
        const expectedEnv = kind === "program override" ? replacement : undefined;
        expect(state.files.get(ENV_FILE)).toBe(keepEnvironment ? generated : expectedEnv);
        expect(fsSync.existsSync(custom)).toBe(true);
        if (keepEnvironment) {
          const edited = "#!/bin/sh\nexec /usr/bin/ssh -N gateway.example\n";
          state.files.set(WRAPPER, edited);
          let output = "";
          const stdout = capturePassThroughOutput((text) => (output += text));
          await uninstallLaunchAgent({ ...control(), stdout });
          expect(output).toContain("OpenClaw kept the service environment files");
          expect(state.files.get(ENV_FILE)).toBe(generated);
          expect(state.files.get(WRAPPER)).toBe(edited);
          state.files.set(WRAPPER, wrapper);
          const unlink = vi.mocked(fs.unlink);
          const remove = expectDefined(unlink.getMockImplementation(), "fixture unlink");
          unlink
            .mockImplementationOnce(remove)
            .mockRejectedValueOnce(Object.assign(new Error("EPERM"), { code: "EPERM" }));
          await uninstallLaunchAgent({ ...control(), stdout });
          expect(state.files.get(WRAPPER)).toBe(wrapper);
          expect(state.files.get(ENV_FILE)).toBe(generated);
          state.files.delete(ENV_FILE);
          await uninstallLaunchAgent({ ...control(), stdout });
          expect(output).toContain("Removed service environment files");
          expect(state.files.has(WRAPPER)).toBe(false);
        }
      }
    },
  );
  it.each([
    { operation: "lstat", code: "EACCES" },
    { operation: "rename", code: "ENOENT" },
  ] as const)(
    "reports $operation $code without leaking the plist path",
    async ({ operation, code }) => {
      if (operation === "rename") {
        setRemovalLaunchAgent();
      }
      const failure = Object.assign(new Error(`${code}: ${operation} '${PLIST}'`), { code });
      using lstat = operation === "lstat" ? vi.spyOn(fs, "lstat") : undefined;
      if (lstat) {
        const inspect = expectDefined(lstat.getMockImplementation(), "fixture lstat");
        lstat.mockImplementation((file, ...options) =>
          file === PLIST ? Promise.reject(failure) : inspect(file, ...options),
        );
      } else {
        vi.mocked(fs.rename).mockRejectedValueOnce(failure);
      }
      const uninstall = uninstallLaunchAgent(control());
      await expect(uninstall).rejects.toThrow(`LaunchAgent removal failed (${code})`);
      await expect(uninstall).rejects.not.toThrow(PLIST);
      if (operation === "rename") {
        expect(state.files.has(PLIST)).toBe(true);
      }
    },
  );

  it.each(["mkdir", "rename"] as const)(
    "removes the booted-out plist when Trash %s is denied without Full Disk Access",
    async (operation) => {
      setRemovalLaunchAgent();
      vi.mocked(fs[operation]).mockRejectedValueOnce(
        Object.assign(new Error(`EPERM: operation not permitted, ${operation}`), { code: "EPERM" }),
      );

      await expect(uninstallLaunchAgent(control())).resolves.toBeUndefined();
      expect(state.files.has(PLIST)).toBe(false);
    },
  );

  it("moves the plist into the Trash without replacing an earlier same-name item", async () => {
    const earlier = "/Users/test/.Trash/ai.openclaw.gateway.plist";
    setRemovalLaunchAgent();
    state.files.set(earlier, "earlier");

    await expect(uninstallLaunchAgent(control())).resolves.toBeUndefined();
    expect(state.files.has(PLIST)).toBe(false);
    expect(state.files.get(earlier)).toBe("earlier");
    expect([...state.files.keys()].filter((file) => file.includes("/.Trash/"))).toHaveLength(2);
  });

  it("preserves the plist when launchctl cannot boot out the service", async () => {
    setRemovalLaunchAgent();
    state.bootoutError = "launchctl bootout permission denied";

    await expect(uninstallLaunchAgent(control())).rejects.toThrow(
      "launchctl bootout failed: launchctl bootout permission denied",
    );
    expect(state.files.has(PLIST)).toBe(true);
  });

  it.each([
    ["gateway", { OPENCLAW_PROFILE: "work" }, "gateway-work.log"],
    ["node", { OPENCLAW_LOG_PREFIX: "node" }, "node.log"],
  ] as const)("says where the %s service log stays", async (kind, extra, fileName) => {
    let output = "";
    const stdout = capturePassThroughOutput((text) => (output += text));
    state.serviceLoaded = false;
    state.files.clear();

    await uninstallLaunchAgent({ env: { ...ENV, ...extra }, stdout }, kind);

    expect(output).toContain("Service log is not removed");
    expect(output).toContain(`/Users/test/Library/Logs/openclaw/${fileName}`);
  });

  it.each(["stopped symlink", "concurrently removed"])(
    "keeps removal idempotent for a %s LaunchAgent",
    async (kind) => {
      setRemovalLaunchAgent();
      if (kind === "stopped symlink") {
        state.serviceLoaded = false;
        state.bootoutError = "Boot-out failed: 5: Input/output error";
      }
      if (kind === "concurrently removed") {
        vi.mocked(fs.rename).mockImplementationOnce(async () => {
          state.files.delete(PLIST);
          throw Object.assign(new Error(`ENOENT: no such file, rename '${PLIST}'`), {
            code: "ENOENT",
          });
        });
      }
      await expect(uninstallLaunchAgent(control())).resolves.toBeUndefined();
      expect(state.files.has(PLIST)).toBe(false);
      if (kind === "stopped symlink") {
        expect(state.launchctlCalls.some((call) => call[0] === "bootout")).toBe(false);
      }
    },
  );
});

describe("launchd install", () => {
  it("rebinds a running demand-only Gateway without enabling login startup or respawn", async () => {
    const programArguments = ["/usr/bin/node", "/openclaw/dist/index.js", "gateway"];
    setLegacyGatewayLaunchAgentPlist(
      PLIST,
      ["<key>RunAtLoad</key><false/>", "<key>KeepAlive</key><false/>"],
      programArguments,
    );
    Object.assign(state, {
      bootstrapStartsService: false,
      bootstrapCode: 5,
      bootstrapError: "Bootstrap failed: 5: Input/output error",
      bootstrapLoadsServiceOnFailure: true,
      bootstrapTransient: true,
    });

    await installLaunchAgent({ ...defaultLaunchAgentFixture(ENV), programArguments });

    expect(launchctlCommandNames().filter((name) => name === "bootstrap")).toHaveLength(1);
    await expect(decodeLaunchdPlistMetadata(await fs.readFile(PLIST))).resolves.toMatchObject({
      ProgramArguments: programArguments,
      RunAtLoad: false,
      KeepAlive: false,
    });
    expect(state.serviceRunning).toBe(true);
  });

  it.each(["replacement", "idle replacement", "same command", "wrong directory"] as const)(
    "accepts a duplicate bootstrap only for the requested replacement (%s)",
    async (scenario) => {
      const programArguments = ["/usr/bin/node", "/new/dist/index.js", "gateway"];
      setGatewayPlist(scenario === "same command" ? programArguments : PREVIOUS_ARGS);
      const idle = scenario === "idle replacement";
      Object.assign(state, {
        serviceRunning: !idle,
        bootstrapStartsService: !idle,
        bootstrapCode: 5,
        bootstrapError: idle ? BOOTSTRAP_EXISTS : "Bootstrap failed: 5: Input/output error",
        bootstrapLoadsServiceOnFailure: true,
        bootstrapTransient: true,
      });
      await installLaunchAgent({
        ...defaultLaunchAgentFixture(ENV),
        programArguments,
        workingDirectory: scenario === "wrong directory" ? "/new" : undefined,
      });
      expect(launchctlCommandNames().filter((name) => name === "bootstrap")).toHaveLength(
        scenario === "replacement" || idle ? 1 : 2,
      );
      expect(state.serviceRunning).toBe(!idle);
    },
  );

  it("aborts before mutation with ambiguous supervision", async () => {
    const previous = setGatewayPlist(PREVIOUS_ARGS);
    state.printError = "launchctl print permission denied";
    state.printFailuresRemaining = 2;

    await expect(install()).rejects.toMatchObject({ reason: "service-membership-unverified" });

    expect(state.files.get(PLIST)).toBe(previous);
    expect(state.fileWrites).toEqual([]);
    expectCommands("print");
  });

  it.each(["fresh install", "deleted plist"])(
    "restores absent artifacts after failed activation (%s)",
    async (scenario) => {
      state.serviceLoaded = false;
      state.serviceRunning = false;
      if (scenario === "deleted plist") {
        state.serviceStates.set(SERVICE_ID, "running");
      } else {
        state.bootoutError = "Boot-out failed: 5: Input/output error";
        state.bootoutCode = 5;
      }
      state.bootstrapError = "Operation not permitted";
      state.bootstrapTransient = true;
      const operation = install({ environment: { OPENCLAW_GATEWAY_PORT: "19000" } });
      await expect(operation).rejects.toThrow(
        "launchctl bootstrap failed: Operation not permitted",
      );
      for (const path of [PLIST, ENV_FILE, WRAPPER]) {
        expect(state.files.has(path)).toBe(false);
      }
      expect(state).toMatchObject({ serviceLoaded: false, serviceRunning: false });
    },
  );

  it("fails closed when rollback cannot determine the replacement state", async () => {
    state.printNotLoadedRemaining = 2;
    state.printError = "launchctl print permission denied";
    state.printFailuresRemaining = 1;
    state.bootstrapError = "Operation not permitted";

    const error = await install().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("launchctl bootstrap failed: Operation not permitted"),
      }),
      expect.objectContaining({ message: expect.stringContaining("could not determine whether") }),
    ]);
    expect(state.files.has(PLIST)).toBe(true);
  });

  it.each([true, false])(
    "preserves policy and supervision after bootstrap failure (enabled=%s)",
    async (enabled) => {
      const previous = setGatewayPlist(PREVIOUS_ARGS);
      state.fileModes.set(PLIST, 0o600);
      if (!enabled) {
        state.printDisabledOutput = 'disabled services = {\n\t"ai.openclaw.gateway" => disabled\n}';
      }
      state.bootstrapError = "injected activation failure";
      state.bootstrapTransient = true;
      const operation = install({ preserveAutoStart: true });
      await expect(operation).rejects.toThrow("injected activation failure");
      expect(state.files.get(PLIST)).toBe(previous);
      expect(state).toMatchObject({ serviceLoaded: true, serviceRunning: true });
      expect(await isLaunchAgentEnabled({ env: ENV })).toBe(enabled);
    },
  );
  it.each([
    [true, true],
    [true, false],
    [false, true],
  ])(
    "restores the previous LaunchAgent and runs the hook only once booted-out PIDs exit (replacement loads=%s, exits=%s)",
    async (replacementLoads, exits) => {
      const previous = setGatewayPlist(PREVIOUS_ARGS);
      Object.assign(state, {
        bootstrapError: "injected activation failure",
        bootstrapTransient: true,
        bootstrapLoadsServiceOnFailure: replacementLoads,
      });
      let pidChecks = 0;
      isPidDefinitelyDead.mockImplementation(() => exits && ++pidChecks > 2);
      const checksAtHook: number[] = [];
      const beforeRecovery = async () => void checksAtHook.push(pidChecks);

      const error = await runWithFakeTimers(() =>
        install({ beforeRecovery }).catch((e: unknown) => e),
      );
      expect(error instanceof AggregateError).toBe(!exits);
      expect(checksAtHook).toEqual(exits ? [3] : []);
      expect(state.files.get(PLIST)).toBe(previous);
    },
  );

  it.each(["install", "restart"] as const)(
    "refuses %s before user LaunchAgent mutation when a system daemon owns it",
    async (action) => {
      launchdSystemState.assertNoSystemLaunchDaemonOwnership.mockRejectedValue(
        createSystemOwnershipError(),
      );
      const args = defaultLaunchAgentFixture(ENV);
      const operations = {
        install: installLaunchAgent,
        restart: restartLaunchAgent,
      };
      await expect(operations[action](args)).rejects.toThrow("system ownership blocked: loaded");
      expect(state.fileWrites).toEqual([]);
      expect(launchctlCommandNames()).toEqual(action === "install" ? ["print", "print"] : []);
      expect(handoff).not.toHaveBeenCalled();
    },
  );

  it("keeps the direct service definition when launchd refuses to unload it for repair", async () => {
    const previous = setGatewayPlist(PREVIOUS_ARGS);
    state.bootoutError = "fixture bootout refusal";
    state.bootoutCode = 78;
    await expect(repairDirectGateway()).rejects.toThrow("fixture bootout refusal");

    expect(state.files.get(PLIST)).toBe(previous);
    expect(state.serviceRunning).toBe(true);
  });

  it.each(["starts", "times out"])(
    "waits for a repaired RunAtLoad Gateway that %s",
    async (outcome) => {
      setLegacyGatewayLaunchAgentPlist(PLIST, ["<key>RunAtLoad</key><true/>"], PREVIOUS_ARGS);
      const previous = state.files.get(PLIST);
      state.bootstrapStartsService = false;
      const execute = launchdExec.execLaunchctl;
      using launchctl = vi.spyOn(launchdExec, "execLaunchctl");
      launchctl.mockImplementation(async (...args) => {
        const result = await execute(...args);
        if (args[0][0] === "print" && result.stdout.includes("runs = 0")) {
          state.serviceRunning = outcome === "starts";
          state.bootstrapStartsService = true;
        }
        return result;
      });

      if (outcome === "starts") {
        await repairDirectGateway();
        expect(state.files.get(PLIST)).toContain("openclaw-launcher.mjs");
      } else {
        const refused = () => expect(repairDirectGateway()).rejects.toThrow("did not start");
        await runWithFakeTimers(refused);
        expect(state.files.get(PLIST)).toBe(previous);
      }
      expect(state.serviceRunning).toBe(true);
      expect(launchctlCommandNames()).not.toContain("kickstart");
    },
  );

  it.each([true, false])("checks an inactive replacement (RunAtLoad=%s)", async (auto) => {
    setLegacyGatewayLaunchAgentPlist(
      PLIST,
      [`<key>RunAtLoad</key><${auto}/>`, "<key>KeepAlive</key><false/>"],
      PREVIOUS_ARGS,
    );
    const previous = state.files.get(PLIST);
    state.serviceRunning = false;
    state.bootstrapStartsService = false;
    const execute = launchdExec.execLaunchctl;
    using launchctl = vi.spyOn(launchdExec, "execLaunchctl");
    launchctl.mockImplementation(async (...args) => {
      const result = await execute(...args);
      const fields = auto
        ? "properties = runatload\n\truns = 1\n\tlast exit status = 1"
        : "properties = inferred program\n\truns = 0";
      const stdout = result.stdout.replace(
        "state = waiting\n\truns = 0",
        `state = not running\n\t${fields}`,
      );
      return { ...result, stdout };
    });
    if (auto) {
      await expect(repairDirectGateway()).rejects.toThrow("did not start");
      expect(state.files.get(PLIST)).toBe(previous);
    } else {
      await repairDirectGateway();
      expect(state.files.get(PLIST)).toContain("openclaw-launcher.mjs");
      expect(state.serviceRunning).toBe(false);
    }
  });

  it("resumes a manually started Gateway when its saved LaunchAgent omits RunAtLoad", async () => {
    setLegacyGatewayLaunchAgentPlist(PLIST, ["<key>KeepAlive</key><false/>"], PREVIOUS_ARGS);
    state.bootstrapStartsService = false;
    await repairDirectGateway();
    expect(state.serviceRunning).toBe(true);
  });

  it.each(["unloaded", "waiting"])(
    "starts a demand-only Gateway during launcher repair when %s",
    async (prior) => {
      setLegacyGatewayLaunchAgentPlist(
        PLIST,
        ["<key>RunAtLoad</key><false/>", "<key>KeepAlive</key><false/>"],
        PREVIOUS_ARGS,
      );
      Object.assign(state, {
        serviceLoaded: prior === "waiting",
        serviceRunning: false,
        bootstrapStartsService: false,
      });
      if (prior === "waiting") {
        const previous = state.files.get(PLIST);
        state.bootstrapError = "injected activation failure";
        state.bootstrapTransient = true;
        await expect(repairDirectGateway()).rejects.toThrow("injected activation failure");
        expect(state.files.get(PLIST)).toBe(previous);
        expect(state).toMatchObject({ serviceLoaded: true, serviceRunning: false });
      }
      await repairDirectGateway();
      expect(state.serviceRunning).toBe(true);
    },
  );

  it("requires a confirmed service match before staging a launcher repair", async () => {
    setGatewayPlist(PREVIOUS_ARGS);
    const files = await captureLaunchAgentInstallFiles(ENV);
    launchctlSpawnSync.mockReturnValueOnce({
      status: 1,
      stdout: "",
      stderr: "fixture inspection unavailable",
    });
    const stage = vi.fn(async () => {
      throw new Error("fixture stopped before any write");
    });
    await expect(
      installNativeLaunchAgent(defaultLaunchAgentFixture(ENV), {
        files,
        stage,
        commitPin: vi.fn(),
      }),
    ).rejects.toThrow(/saved service/);
    expect(stage).not.toHaveBeenCalled();
  });

  it("keeps loaded reinstall deactivation failures fatal", async () => {
    setGatewayPlist();
    state.bootoutError = "Boot-out failed: 5: Input/output error";
    state.bootoutCode = 5;

    await expect(install()).rejects.toThrow(
      "launchctl bootout failed: Boot-out failed: 5: Input/output error",
    );
  });

  it("writes LaunchAgent environment to an owner-only env file when provided", async () => {
    const tmpDir = "/Users/test/.openclaw/tmp";
    const apiKey = "secret-api-key";
    await install({
      environment: { TMPDIR: tmpDir, OPENAI_API_KEY: apiKey, NODE_OPTIONS: "", UNUSED: "" },
    });

    const plist = state.files.get(PLIST) ?? "";
    expect(plist).not.toContain("<key>EnvironmentVariables</key>");
    expect(plist).not.toContain(apiKey);
    expect(readPlistProgramArgumentStrings(plist)).toEqual(WRAPPED_ARGS);
    const envFile = state.files.get(ENV_FILE) ?? "";
    expect(envFile).toContain(`export TMPDIR='${tmpDir}'`);
    expect(state.dirs.has(tmpDir)).toBe(true);
    expect(state.dirModes.get(tmpDir)).toBe(0o700);
    expect(plist).toContain("<key>Umask</key>\n    <integer>63</integer>");
    expect(envFile).toContain(`export OPENAI_API_KEY='${apiKey}'`);
    expect(envFile).toContain("export NODE_OPTIONS=''");
    expect(envFile).not.toContain("UNUSED");
    expect(state.fileModes.get(ENV_FILE)).toBe(0o600);
    expect(state.fileModes.get(WRAPPER)).toBe(0o700);
    expect(state.dirModes.get("/Users/test/.openclaw/service-env")).toBe(0o700);

    const command = await readLaunchAgentProgramArguments(ENV);
    expect(command).toMatchObject({
      programArguments: defaultProgramArguments,
      environment: { TMPDIR: tmpDir, OPENAI_API_KEY: apiKey, NODE_OPTIONS: "" },
      environmentValueSources: { TMPDIR: "file", OPENAI_API_KEY: "file" },
    });
  });

  it("warns before overwriting a customized generated LaunchAgent env wrapper during restart rewrite", async () => {
    await install({ environment: { OPENCLAW_GATEWAY_PORT: "18789" } });
    const generatedWrapper = expectDefined(state.files.get(WRAPPER), "generated wrapper");
    state.files.set(
      WRAPPER,
      generatedWrapper.replace('exec "$@"', 'echo "custom-secret-provider-marker"\nexec "$@"'),
    );
    const { stdout, text } = captureOutput("utf8");

    await restartLaunchAgent({ env: ENV, stdout });

    expect(text()).toContain("Warning:");
    expect(text()).toContain("contains custom behavior and will be overwritten");
    expect(text()).toContain("openclaw gateway install --wrapper <path>");
    expect(text()).toContain("OPENCLAW_WRAPPER");
    expect(state.files.get(WRAPPER)).toBe(generatedWrapper);
  });

  it.each(["legacy shell", "mangled paths"] as const)(
    "repairs generated environment wrappers on restart: %s",
    async (kind) => {
      const mangled = kind === "mangled paths";
      const callerEnv = createDefaultLaunchdEnv();
      const stateDir = "/Users/test/service-env/custom-state";
      const environment = {
        OPENCLAW_GATEWAY_PORT: mangled ? "18789" : "19007",
        ...(mangled ? { OPENCLAW_STATE_DIR: stateDir } : {}),
      };
      const serviceEnv = mangled ? { ...callerEnv, OPENCLAW_STATE_DIR: stateDir } : callerEnv;
      await installLaunchAgent(defaultLaunchAgentFixture(serviceEnv, { environment }));
      const artifactDir = mangled ? `${stateDir}/service-env` : "/Users/test/.openclaw/service-env";
      const envFilePath = `${artifactDir}/ai.openclaw.gateway.env`;
      const wrapperPath = `${artifactDir}/ai.openclaw.gateway-env-wrapper.sh`;
      const mangle = (name: string) => `${artifactDir}/[${name}](http:/${name})`;
      const badEnvFile = mangle("ai.openclaw.gateway.env");
      const badWrapper = mangle("ai.openclaw.gateway-env-wrapper.sh");
      const original = state.files.get(PLIST) ?? "";
      const broken = mangled
        ? original.replace(wrapperPath, badWrapper).replace(envFilePath, badEnvFile)
        : original.replace(`<string>${LAUNCH_AGENT_ENV_WRAPPER_SHELL}</string>\n      `, "");
      state.files.set(PLIST, broken);
      await restartLaunchAgent(launchAgentControlFixture(callerEnv));
      const rewritten = state.files.get(PLIST) ?? "";
      expect(readPlistProgramArgumentStrings(rewritten)).toEqual(WRAPPED_ARGS);
      if (mangled) {
        expect(rewritten).not.toContain(badEnvFile);
        expect(rewritten).not.toContain(badWrapper);
        const rewrittenEnv = state.files.get(ENV_FILE) ?? "";
        expect(rewrittenEnv).toContain("export OPENCLAW_GATEWAY_PORT='18789'");
        expect(rewrittenEnv).toContain(`export OPENCLAW_STATE_DIR='${stateDir}'`);
      } else {
        expectProtectedCleanup(19007);
      }
    },
  );

  it.each(["matching", "staged", "staged demand-only"] as const)(
    "uses the %s command on the next restart",
    async (definition) => {
      const programArguments = ["/usr/bin/node", "/checkout/dist/index.js", "gateway"];
      const args = { ...defaultLaunchAgentFixture(ENV), programArguments };
      await installLaunchAgent(args);
      state.printOutput = [
        "state = running",
        "pid = 4242",
        "program = /usr/bin/node",
        "arguments = {",
        ...programArguments.map((arg) => `\t${arg}`),
        "}",
      ].join("\n");
      if (definition !== "matching") {
        await stageLaunchAgent({
          ...args,
          programArguments: [
            "/usr/bin/node",
            "/state/git-install/openclaw-launcher.mjs",
            "gateway",
          ],
        });
      }
      state.bootstrapStartsService = definition !== "staged demand-only";
      state.launchctlCalls.length = 0;
      const onRestartAttempted = vi.fn(() => {
        expect(launchctlCommandNames()).not.toContain("bootstrap");
      });

      await restartLaunchAgent(control({ preserveDefinition: true, onRestartAttempted }));
      expect(onRestartAttempted).toHaveBeenCalledOnce();
      expect(state.serviceRunning).toBe(true);

      const commands = launchctlCommandNames();
      if (definition !== "matching") {
        expect(commands).toContain("bootout");
        expect(commands).toContain("bootstrap");
        expect(state.launchctlCalls).not.toContainEqual(["kickstart", "-k", SERVICE_ID]);
      } else {
        expect(commands).toContain("kickstart");
        expect(commands).not.toContain("bootout");
        expect(commands).not.toContain("bootstrap");
      }
    },
  );

  it("publishes the rewritten plist before restart bootstrap", async () => {
    state.serviceLoaded = false;
    setGatewayPlist(["node", "gateway.js"], { OPENCLAW_SERVICE_VERSION: "2026.4.24" });

    const execLaunchctl = launchdExec.execLaunchctl;
    using launchctl = vi.spyOn(launchdExec, "execLaunchctl");
    let plist: string | undefined;
    launchctl.mockImplementation(async (...args) => {
      if (args[0][0] === "bootstrap") {
        plist = await fs.readFile(expectDefined(args[0][2], "bootstrap plist path"), "utf8");
      }
      return await execLaunchctl(...args);
    });
    await restartLaunchAgent(control());

    const logPath = "/Users/test/Library/Logs/openclaw/gateway.log";
    expect(plist).toContain("<key>StandardInPath</key>");
    expect(plist).toContain(`<key>StandardOutPath</key>\n    <string>${logPath}</string>`);
    expect(plist).toContain(`<key>StandardErrorPath</key>\n    <string>${logPath}</string>`);
    expect(plist).toContain("<key>KeepAlive</key>\n    <true/>");
    expect(plist).toContain("<string>node</string>");
    expect(plist).not.toContain("OPENCLAW_SERVICE_VERSION");
  });

  it("tightens writable parents without widening private directories", async () => {
    state.dirs.add("/Users/test");
    state.dirModes.set("/Users/test", 0o777);
    state.dirs.add("/Users/test/Library");
    state.dirModes.set("/Users/test/Library", 0o700);
    await install();
    expect(state.dirModes.get("/Users/test")).toBe(0o755);
    expect(state.dirModes.get("/Users/test/Library")).toBe(0o700);
    expect(state.dirModes.get("/Users/test/Library/LaunchAgents")).toBe(0o755 & ~process.umask());
    expect(state.fileModes.get(resolveLaunchAgentPlistPath(ENV))).toBe(0o644);
  });

  it.each([
    ["loaded without a PID", true, false],
    ["unloaded with original PID alive", false, true],
  ] as const)("rejects stop success when %s", async (_name, loaded, running) => {
    const { stdout, text } = captureOutput();
    state.bootoutLeavesLoaded = loaded;
    state.serviceRunning = running;
    isPidDefinitelyDead.mockReturnValue(!running);

    await expect(runWithFakeTimers(() => stopLaunchAgent({ env: ENV, stdout }))).rejects.toThrow(
      "launchctl bootout gui/",
    );
    expect(text()).not.toContain("Stopped LaunchAgent");
    expect(cleanStaleGatewayProcessesSync).not.toHaveBeenCalled();
  });

  it("refuses verified stop when launchd reports running without a PID", async () => {
    state.printOutput = "state = running\n";
    await expect(stopLaunchAgent(control())).rejects.toMatchObject({
      reason: "service-membership-unverified",
    });
  });

  it("waits for both asynchronous label teardown and process exit", async () => {
    vi.useFakeTimers();
    const { stdout, text } = captureOutput();
    state.bootoutLeavesLoaded = true;
    isPidDefinitelyDead.mockReturnValue(false);
    try {
      const stopped = stopLaunchAgent({ env: createDefaultLaunchdEnv(), stdout });
      await vi.advanceTimersByTimeAsync(500);
      expect(text()).not.toContain("Stopped LaunchAgent");
      state.serviceLoaded = false;
      await vi.advanceTimersByTimeAsync(500);
      expect(text()).not.toContain("Stopped LaunchAgent");
      isPidDefinitelyDead.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(500);
      await stopped;
      expect(text()).toContain("Stopped LaunchAgent");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["free", "busy"] as const)(
    "verifies the configured non-loopback host before reporting stop success (initially %s)",
    async (portStatus) => {
      const env = createLaunchdEnvWithGatewayPort("19011");
      resolveGatewayServiceProbeHosts.mockResolvedValue(["192.0.2.40"]);
      inspectPortUsage.mockResolvedValueOnce({
        port: 19011,
        status: portStatus,
        listeners: [],
        hints: [],
      });

      probePortUsage.mockResolvedValueOnce("busy").mockResolvedValueOnce("unknown");
      const { stdout, text } = captureOutput();
      await runWithFakeTimers(() => stopLaunchAgent({ env, stdout }));
      expect(inspectPortUsage).toHaveBeenCalledWith(19011, { probeHosts: ["192.0.2.40"] });
      if (portStatus === "busy") {
        expect(probePortUsage).toHaveBeenCalledWith(19011, ["192.0.2.40"]);
      } else {
        expect(probePortUsage).not.toHaveBeenCalled();
      }
      expect(text()).toContain("Stopped LaunchAgent");
    },
  );

  it("rejects stop success when disable fails and the gateway port stays busy", async () => {
    const port = 19008;
    const env = createLaunchdEnvWithGatewayPort(String(port));
    const { stdout, text } = captureOutput();
    const onMutation = vi.fn();
    state.disableError = "Operation not permitted";
    mockPort(port, "busy");
    probePortUsage.mockResolvedValue("busy");
    formatPortDiagnostics.mockReturnValue([`Port ${port} is held by pid 4242.`]);

    await expect(
      runWithFakeTimers(() => stopLaunchAgent({ env, stdout, disable: true, onMutation })),
    ).rejects.toThrow(
      `gateway port ${port} is still busy after LaunchAgent stop\nPort ${port} is held by pid 4242.`,
    );

    expect(onMutation).toHaveBeenCalledWith({ mode: "disable-bootout" });
    expect(text()).toContain("used bootout fallback");
    expect(text()).not.toContain("Stopped LaunchAgent");
  });

  it("keeps an already-unloaded service disabled when --disable is passed", async () => {
    state.serviceLoaded = false;
    state.serviceRunning = false;
    await stopLaunchAgent(control({ disable: true }));
    expect(await isLaunchAgentOperatorDisabled(ENV)).toBe(true);
    expect(state.serviceLoaded).toBe(false);
    expect(state.printDisabledOutput).toContain('"ai.openclaw.gateway" => disabled');
    await startLaunchAgent(control());
    expect(await isLaunchAgentOperatorDisabled(ENV)).toBe(false);
  });

  it("audits persisted disable when bootout fails", async () => {
    const onMutation = vi.fn();
    state.bootoutError = "bootout failed";
    await expect(stopLaunchAgent(control({ disable: true, onMutation }))).rejects.toThrow(
      "launchctl bootout failed",
    );
    expect(onMutation).toHaveBeenCalledWith({ mode: "disable" });
    expect(onMutation).not.toHaveBeenCalledWith({ mode: "disable-bootout" });
  });

  it("sanitizes launchctl details before writing warnings (--disable)", async () => {
    const { stdout, text } = captureOutput();
    state.disableError = "boom\n\u001b[31mred\u001b[0m\tmsg";

    await stopLaunchAgent({ env: ENV, stdout, disable: true });

    expect(text()).not.toContain("\u001b[31m");
    expect(text()).not.toContain("\nred\n");
    expect(text()).toContain("boom red msg");
    expect(state.serviceLoaded).toBe(false);
    expect(text()).toContain("Stopped LaunchAgent (degraded)");
  });

  it("starts a loaded LaunchAgent and audits before output", async () => {
    const write = vi.fn();
    const onMutation = vi.fn(({ mode }: { mode: string }) => {
      if (mode === "kickstart") {
        throw new Error("audit failed");
      }
    });

    await expect(
      startLaunchAgent({
        env: ENV,
        stdout: { write } as unknown as NodeJS.WritableStream,
        onMutation,
      }),
    ).resolves.toBeUndefined();

    expect(onMutation.mock.calls).toEqual([[{ mode: "enable" }], [{ mode: "kickstart" }]]);
    expect(
      expectDefined(onMutation.mock.invocationCallOrder[1], "kickstart audit call order"),
    ).toBeLessThan(expectDefined(write.mock.invocationCallOrder[0], "start output call order"));
  });

  it.each(["start", "restart"] as const)(
    "fails already-loaded %s bootstrap immediately instead of waiting for teardown",
    async (action) => {
      const env = action === "restart" ? createLaunchdEnvWithGatewayPort("18789") : ENV;
      const onMutation = vi.fn();
      if (action === "restart") {
        setLaunchAgentPlist(env, "ai.openclaw.gateway", ["node", "gateway.js"]);
        state.bootstrapLoadsServiceOnFailure = true;
      } else {
        state.kickstartError = "Could not find service";
        state.kickstartFailuresRemaining = 1;
      }
      state.bootstrapError = BOOTSTRAP_EXISTS;
      state.bootstrapCode = 5;
      const activate = action === "start" ? startLaunchAgent : restartLaunchAgent;
      const result = activate(launchAgentControlFixture(env, { onMutation }));
      await expect(result).rejects.toThrow(
        "launchctl bootstrap failed: Could not bootstrap service: 5: Input/output error",
      );
      expect(state.launchctlCalls.filter(([command]) => command === "bootstrap")).toHaveLength(1);
      if (action === "start") {
        expect(onMutation).not.toHaveBeenCalledWith({ mode: "bootstrap" });
      } else {
        await expect(result).rejects.not.toThrow("is not loaded");
      }
    },
  );

  it("audits kickstart before a later output failure", async () => {
    const env = createLaunchdEnvWithGatewayPort("18789");
    await install();
    const onMutation = vi.fn();
    const stdout = {
      write: vi.fn(() => {
        throw new Error("output failed");
      }),
    } as unknown as NodeJS.WritableStream;

    await expect(restartLaunchAgent({ env, stdout, onMutation })).rejects.toThrow("output failed");

    expect(onMutation.mock.calls).toEqual([[{ mode: "enable" }], [{ mode: "kickstart" }]]);
  });

  it.each([
    { scenario: "teardown", termination: "exit" },
    { scenario: "teardown", termination: "timeout" },
    { scenario: "in-progress", termination: "exit" },
    { scenario: "in-progress", termination: "timeout" },
  ] as const)(
    "accepts $scenario bootstrap output only after a completed command ($termination)",
    async ({ scenario, termination }) => {
      const env = createLaunchdEnvWithGatewayPort("18789");
      const detail =
        scenario === "teardown" ? "Bootstrap failed: 5: Input/output error" : BOOTSTRAP_PROGRESS;
      state.bootstrapError = detail;
      if (scenario === "teardown") {
        setLaunchAgentPlist(env, "ai.openclaw.gateway", ["node", "gateway.js"]);
        state.bootstrapTransient = true;
      } else {
        setLegacyGatewayLaunchAgentPlist(resolveLaunchAgentPlistPath(env), [
          "    <key>StandardOutPath</key>",
          "    <string>/Users/test/.openclaw-default/logs/gateway.log</string>",
        ]);
        state.bootstrapLoadsServiceOnFailure = true;
      }
      state.bootstrapCode = termination === "exit" ? 5 : 1;
      state.bootstrapTermination = termination;
      const onMutation = vi.fn();

      const restart = () => restartLaunchAgent(launchAgentControlFixture(env, { onMutation }));
      const result = scenario === "teardown" ? runWithFakeTimers(restart) : restart();

      if (termination === "exit") {
        await expect(result).resolves.toEqual({ outcome: "completed" });
      } else {
        await expect(result).rejects.toThrow(`launchctl bootstrap failed: ${detail}`);
      }
      expect(state.serviceLoaded).toBe(true);
      if (scenario === "teardown" || termination === "exit") {
        expect(onMutation).toHaveBeenCalledWith({ mode: "bootstrap" });
      } else {
        expect(onMutation).not.toHaveBeenCalledWith({ mode: "bootstrap" });
      }
    },
  );

  it("reports the LaunchAgent as unloaded when bootstrap teardown never clears", async () => {
    const env = createLaunchdEnvWithGatewayPort("18789");
    setLaunchAgentPlist(env, "ai.openclaw.gateway", ["node", "gateway.js"]);
    state.bootstrapError = "Bootstrap failed: 5: Input/output error";
    state.bootstrapCode = 5;

    const error = await runWithFakeTimers(() =>
      restartLaunchAgent(launchAgentControlFixture(env)),
    ).catch((caught: unknown) => caught);

    expect(state.serviceLoaded).toBe(false);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(
      "launchctl bootstrap failed: Bootstrap failed: 5: Input/output error",
    );
    expect(message).toContain(`LaunchAgent ${DOMAIN}/ai.openclaw.gateway is not loaded`);
    expect(message).toContain("The gateway is down and launchd has no job left to respawn it.");
    expect(message).toContain("openclaw gateway start");
  });

  it.each(["supervisor", "launcher child"])(
    "protects the current launchd %s across dual-stack listeners",
    async (kind) => {
      const managedPidAfterCleanup = 4343;
      const listenerPid = kind === "supervisor" ? managedPidAfterCleanup : 4344;
      nativeListenerMembership.mockReturnValue("inside");
      const listeners = [
        { pid: listenerPid, address: "TCP 127.0.0.1:19002 (LISTEN)" },
        { pid: listenerPid, address: "TCP [::1]:19002 (LISTEN)" },
      ];
      vi.stubEnv("BOUNDARY_PARENT_ONLY", "synthetic");
      const env = createLaunchdEnvWithGatewayPort("19002");
      state.printOutput = ["state = running", `pid = ${managedPidAfterCleanup}`].join("\n");
      mockPort(19002, "busy", listeners);

      const result = await restartLaunchAgent(launchAgentControlFixture(env));

      expect(result).toEqual({ outcome: "completed" });
      expectProtectedCleanup(19002);
      expect(state.cleanupProtectedPids).toEqual([managedPidAfterCleanup]);
      if (kind === "launcher child") {
        expect(nativeListenerMembership).toHaveBeenCalledExactlyOnceWith(
          listenerPid,
          managedPidAfterCleanup,
        );
      } else {
        expect(nativeListenerMembership).not.toHaveBeenCalled();
      }
      expect(launchctlSpawnSync).toHaveBeenCalledWith(
        "launchctl",
        ["print", SERVICE_ID],
        expect.objectContaining({
          env: expect.not.objectContaining({ BOUNDARY_PARENT_ONLY: "synthetic" }),
          timeout: 2_000,
        }),
      );
    },
  );

  it.each(["outside", "unknown", "absent"] as const)(
    "rejects %s listener membership before mutating launchd",
    async (membership) => {
      nativeListenerMembership.mockReturnValue(membership);
      const env = createLaunchdEnvWithGatewayPort("19002");
      setLaunchAgentPlist(env, "ai.openclaw.gateway", ["node", "gateway.js"]);
      const plistPath = resolveLaunchAgentPlistPath(env);
      const originalPlist = state.files.get(plistPath);
      mockPort(19002, "busy", [
        { pid: 4242, address: "TCP 127.0.0.1:19002 (LISTEN)" },
        { pid: 5151, address: "TCP [::1]:19002 (LISTEN)" },
      ]);
      formatPortDiagnostics.mockReturnValue(["Port 19002 is already in use."]);

      await expect(restartLaunchAgent(launchAgentControlFixture(env))).rejects.toThrow(
        "gateway port 19002 is busy but is not verifiably owned by LaunchAgent ai.openclaw.gateway",
      );

      expectProtectedCleanup(19002);
      expect(state.cleanupProtectedPids).toEqual([4242]);
      expectCommands("print print print");
      expect(state.files.get(plistPath)).toBe(originalPlist);
      expect(state.fileWrites).toHaveLength(0);
    },
  );

  it("reloads the LaunchAgent when Doctor restoration fails on an unowned listener", async () => {
    const env = createLaunchdEnvWithGatewayPort("19002");
    setLaunchAgentPlist(env, "ai.openclaw.gateway", ["node", "gateway.js"]);
    state.serviceLoaded = false;
    state.serviceRunning = false;
    cleanStaleGatewayProcessesSync.mockImplementationOnce(() => []);
    mockPort(19002, "busy", [{ pid: 5151, address: "TCP 127.0.0.1:19002 (LISTEN)" }]);

    await expect(
      restartLaunchAgent(
        launchAgentControlFixture(env, {
          preserveDefinition: true,
          preserveAutoStart: true,
        }),
      ),
    ).rejects.toThrow(`LaunchAgent ${SERVICE_ID} is loaded. Run openclaw gateway status --deep`);

    expect(state.serviceLoaded).toBe(true);
    expect(state.launchctlCalls.some(([command]) => command === "bootstrap")).toBe(true);
    expect(state.launchctlCalls.some(([command]) => command === "kickstart")).toBe(false);
    expect(state.fileWrites).toHaveLength(0);
  });

  it.each([
    ["start", "stopped", "", true],
    ["start", "bootstrap-kickstart", "Could not find service", true],
    ["restart", "demand-only", "Operation not permitted", true],
    ["restart", "loaded", "", true],
    ["restart", "stopped", "", true],
    ["restart", "stopped", "Input/output error", false],
  ] as const)(
    "settles %s after kickstart failure (%s, %s, preserve=%s)",
    async (action, phase, detail, preserveDefinition) => {
      await install();
      state.launchctlCalls.length = 0;
      if (phase !== "loaded") {
        await stopLaunchAgent(control());
      }
      state.kickstartError = detail;
      state.bootstrapStartsService = phase !== "demand-only";
      state.kickstartFailuresRemaining = phase === "loaded" || phase === "stopped" ? 1 : 2;
      state.kickstartUnloadsService = phase === "bootstrap-kickstart";
      const activate = action === "start" ? startLaunchAgent : restartLaunchAgent;
      const result = activate(control({ preserveDefinition }));
      if (phase === "stopped") {
        await expect(result).resolves.toEqual(
          action === "start" ? undefined : { outcome: "completed" },
        );
        expect(state.serviceRunning).toBe(true);
      } else {
        await expect(result).rejects.toThrow(
          phase === "demand-only"
            ? `LaunchAgent ${SERVICE_ID} is loaded, but OpenClaw couldn't start it. Fix the error above and retry the restart command.`
            : `LaunchAgent ${SERVICE_ID} is loaded. Run openclaw gateway status --deep`,
        );
        await expect(result).rejects.toThrow(`launchctl kickstart failed: ${detail}`.trim());
      }
      expect(state.serviceLoaded).toBe(true);
      expect(launchctlCommandNames().includes("bootstrap")).toBe(phase !== "loaded");
    },
  );

  it("shows actionable guidance when launchctl gui domain does not support bootstrap", async () => {
    state.bootstrapError = GUI_UNAVAILABLE;
    const installing = install();
    await expect(installing).rejects.toThrow("logged-in macOS GUI session");
    await expect(installing).rejects.toThrow("wrong user (including sudo)");
    await expect(installing).rejects.toThrow("https://docs.openclaw.ai/gateway");
  });
});

describe("retained LaunchAgent policy", () => {
  beforeEach(() => {
    vi.spyOn(currentService, "isCurrentProcessInsideLaunchdService").mockResolvedValue(false);
    vi.spyOn(launchdRuntime, "resolveLaunchAgentGatewayContext").mockImplementation(
      async (env) => ({
        env,
        port: null,
        probeHosts: [],
      }),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(
    ["loaded", "not-loaded", "bootstrap-failure"].flatMap((scenario) =>
      [true, false].map((preserveAutoStart) => ({ scenario, preserveAutoStart })),
    ),
  )(
    "retains launchd policy: $scenario preserve=$preserveAutoStart",
    async ({ scenario, preserveAutoStart }) => {
      await install();
      state.launchctlCalls.length = 0;
      Object.assign(state, {
        serviceLoaded: scenario === "loaded",
        serviceRunning: false,
        kickstartFailuresRemaining: scenario === "loaded" ? 0 : 1,
        kickstartError: "Could not find service",
        bootstrapError: scenario === "bootstrap-failure" ? "fixture bootstrap failure" : "",
        bootstrapCode: 5,
        bootstrapTransient: true,
      });
      const result = restartLaunchAgent(control({ preserveDefinition: true, preserveAutoStart }));
      if (scenario === "bootstrap-failure") {
        await expect(result).rejects.toThrow("fixture bootstrap failure");
      } else {
        await expect(result).resolves.toEqual({ outcome: "completed" });
      }
      expect(state.serviceLoaded).toBe(true);
      const commands = launchctlCommandNames();
      expect(commands.includes("enable")).toBe(!preserveAutoStart);
      expect(commands).not.toContain("disable");
      expect(commands).not.toContain("bootout");
      if (scenario !== "loaded") {
        expect(commands).toContain("bootstrap");
      }
    },
  );

  it.each(
    (["start", "restart"] as const).flatMap((action) =>
      [
        "activation",
        "nested-activation",
        "restoration",
        "disabled-bootstrap",
        "disabled-restoration",
      ].map((phase) => ({ action, phase })),
    ),
  )(
    "preserves uncertain cleanup during $action $phase without further native commands",
    async ({ action, phase }) => {
      const cleanup = new CommandProcessCleanupError();
      const failure =
        phase === "nested-activation"
          ? new AggregateError([cleanup], "activation failed")
          : cleanup;
      const commandsAfterUncertainCleanup: string[] = [];
      let uncertainCleanup = false;
      let inspections = 0;
      state.kickstartError = "fixture activation failure";
      state.kickstartCode = 5;
      state.kickstartFailuresRemaining = 1;
      if (phase.startsWith("disabled-")) {
        state.printDisabledOutput = 'disabled services = {\n"ai.openclaw.gateway" => disabled\n}';
      }
      const execute = launchdExec.execLaunchctl;
      vi.spyOn(launchdExec, "execLaunchctl").mockImplementation(async (...args) => {
        const command = args[0][0];
        if (uncertainCleanup) {
          commandsAfterUncertainCleanup.push(command ?? "");
        }
        if (
          (command === "kickstart" && ["activation", "nested-activation"].includes(phase)) ||
          command === "bootstrap"
        ) {
          uncertainCleanup = true;
          throw failure;
        }
        if (command === "print") {
          state.serviceLoaded = ++inspections === 1 && phase !== "disabled-bootstrap";
          state.serviceRunning = false;
        }
        return execute(...args);
      });
      const activate = action === "start" ? startLaunchAgent : restartLaunchAgent;
      await expect(
        activate(
          control({ preserveDefinition: true, preserveAutoStart: true, assertCurrent: () => {} }),
        ),
      ).rejects.toBe(failure);
      expect(commandsAfterUncertainCleanup).toEqual([]);
    },
  );
});

describe("mac profile, whose label the OpenClaw app uses for Launch at Login", () => {
  beforeEach(() => mockProcessPlatform("darwin"));
  afterEach(() => vi.restoreAllMocks());

  const LABEL = "ai.openclaw.mac";
  const MAC_ENV = { ...ENV, OPENCLAW_PROFILE: "mac" };
  const MAC_PLIST = resolveLaunchAgentPlistPath(MAC_ENV);
  const MAC_ENV_FILE = resolveLaunchAgentEnvFilePath(MAC_ENV, LABEL);
  const MAC_WRAPPER = resolveLaunchAgentEnvWrapperPath(MAC_ENV, LABEL);
  const WRAPPED = [LAUNCH_AGENT_ENV_WRAPPER_SHELL, MAC_WRAPPER, MAC_ENV_FILE];
  const SERVICE_ENV = {
    OPENCLAW_SERVICE_MARKER: "openclaw",
    OPENCLAW_SERVICE_KIND: "gateway",
    OPENCLAW_PROFILE: "mac",
  };
  const APP = "/Applications/OpenClaw.app/Contents/MacOS/OpenClaw";
  const MOVED_APP = "/Users/test/My Apps/Claw & Co.app/Contents/MacOS/OpenClaw";
  const APP_ENV = { PATH: "/usr/bin:/bin" };
  const setMacPlist = (args: string[], environment?: Record<string, string>) =>
    setLaunchAgentPlist(MAC_ENV, LABEL, args, environment);
  const installMac = (env = MAC_ENV) =>
    installNativeLaunchAgent(defaultLaunchAgentFixture(env, { environment: SERVICE_ENV }));
  const setLoadedJob = (args: string[], environment: Record<string, string>) => {
    state.serviceLoaded = true;
    state.serviceRunning = true;
    state.printOutput = [
      "state = running",
      "pid = 4242",
      "runs = 1",
      `program = ${args[0]}`,
      "arguments = {",
      ...args.map((arg) => `\t${arg}`),
      "}",
      "environment = {",
      ...Object.entries(environment).map(([key, value]) => `\t${key} => ${value}`),
      "}",
    ].join("\n");
  };
  const setNotLoaded = () => {
    state.serviceLoaded = false;
    state.serviceRunning = false;
  };
  const mutations = () =>
    state.launchctlCalls.filter(([name]) => name !== "print" && name !== "print-disabled");
  const expectRecreated = async () =>
    expect(await readLaunchAgentProgramArguments(MAC_ENV)).toMatchObject({
      programArguments: defaultProgramArguments,
    });

  it.each<{ name: string; file?: string[]; job?: string[]; env?: object; envFile?: string }>([
    { name: "file on disk, not loaded", file: [APP] },
    { name: "file on disk, loaded", file: [APP], job: [APP] },
    { name: "job still loaded after the app removed its file", job: [APP] },
    { name: "loaded job from an earlier Gateway start, file gone", job: [...WRAPPED, APP] },
    { name: "job loaded next to an old Gateway environment file", job: [APP], envFile: "" },
    {
      name: "file of a moved and renamed app with its own state folder",
      file: [MOVED_APP],
      env: { OPENCLAW_STATE_DIR: "/Users/test/s" },
    },
    {
      name: "file that an earlier Gateway start rewrote",
      file: [...WRAPPED, APP],
      envFile: "export OPENCLAW_SERVICE_MARKER='openclaw'\n",
    },
  ])("leaves the app's login item alone: $name", async ({ file, job, env, envFile }) => {
    setNotLoaded();
    if (file) {
      setMacPlist(file, { ...APP_ENV, ...env });
    }
    if (job) {
      setLoadedJob(job, { ...APP_ENV, "my.setting": "value" });
    }
    if (envFile !== undefined) {
      state.files.set(MAC_ENV_FILE, envFile);
    }
    const files = new Map(state.files);
    const args = launchAgentControlFixture(MAC_ENV);
    await expect(installMac()).rejects.toThrow("Launch at Login");
    await expect(startLaunchAgent(args)).rejects.toThrow("Launch at Login");
    await expect(restartLaunchAgent(args)).rejects.toThrow("Launch at Login");
    await expect(stopLaunchAgent({ ...args, disable: true })).rejects.toThrow("Launch at Login");
    await expect(stopLaunchAgent(args)).rejects.toThrow("Launch at Login");
    await expect(repairLaunchAgentBootstrap({ env: MAC_ENV })).resolves.toMatchObject({
      ok: false,
      status: "system-launchdaemon-conflict",
      detail: expect.stringContaining("Launch at Login"),
    });
    expect(state.files).toEqual(files);
    expect(mutations()).toEqual([]);
    expect(cleanStaleGatewayProcessesSync).not.toHaveBeenCalled();
  });

  it.each(["linux", "win32"] as const)("does not look for the app on %s", async (platform) => {
    mockProcessPlatform(platform);
    setLoadedJob([APP], APP_ENV);
    const env = { ...MAC_ENV, OPENCLAW_LAUNCHD_LABEL: "not a label" };
    await expect(launchdRuntime.assertNotMacAppLoginItem(MAC_ENV)).resolves.toBeUndefined();
    await expect(launchdRuntime.assertNotMacAppLoginItem(env)).resolves.toBeUndefined();
    expect(state.launchctlCalls).toEqual([]);
  });

  it("stops a running Gateway whose file the app replaced, but keeps the login item", async () => {
    setMacPlist([APP], APP_ENV);
    setLoadedJob([...WRAPPED, ...PREVIOUS_ARGS], {});
    const files = new Map(state.files);
    const args = launchAgentControlFixture(MAC_ENV);
    await expect(stopLaunchAgent({ ...args, disable: true })).rejects.toThrow("Launch at Login");
    expect(mutations()).toEqual([]);
    await stopLaunchAgent(args);
    expect(mutations()).toEqual([["bootout", `${DOMAIN}/${LABEL}`]]);
    expect(state.files).toEqual(files);
  });

  it("keeps the app running when launchd first fails to describe its job", async () => {
    setMacPlist([APP], APP_ENV);
    setLoadedJob([APP], APP_ENV);
    state.printError = "launchctl timed out";
    state.printFailuresRemaining = 1;
    await expect(stopLaunchAgent(launchAgentControlFixture(MAC_ENV))).rejects.toThrow(
      "Launch at Login",
    );
    expect(mutations()).toEqual([]);
  });

  it("accepts a Gateway whose own launcher is named like the app", async () => {
    setMacPlist(["/opt/tools/Contents/MacOS/OpenClaw", "gateway", "--port", "18789"], SERVICE_ENV);
    await expect(launchdRuntime.assertNotMacAppLoginItem(MAC_ENV)).resolves.toBeUndefined();
  });

  it("recognizes the app's file for a differently cased profile name", async () => {
    const env = { ...ENV, OPENCLAW_PROFILE: "Mac" };
    setNotLoaded();
    state.files.set(resolveLaunchAgentPlistPath(env), setMacPlist([APP], APP_ENV));
    await expect(installMac(env)).rejects.toThrow("Launch at Login");
    expect(mutations()).toEqual([]);
  });

  it.each<[string, string[], Record<string, string>]>([
    ["with an environment file", [...WRAPPED, ...PREVIOUS_ARGS], {}],
    ["with inline settings from an old install", PREVIOUS_ARGS, SERVICE_ENV],
  ])("replaces a loaded Gateway whose file is gone, %s", async (_name, args, environment) => {
    setLoadedJob(args, environment);
    await installMac();
    await expectRecreated();
    expect(mutations().filter(([name]) => name === "bootout" || name === "bootstrap")).toEqual([
      ["bootout", `${DOMAIN}/${LABEL}`],
      ["bootstrap", DOMAIN, MAC_PLIST],
    ]);
    expect(state).toMatchObject({ serviceLoaded: true, serviceRunning: true });
  });

  it.each<[string, () => unknown]>([
    ["nothing there", setNotLoaded],
    ["an old install with inline settings", () => setMacPlist(PREVIOUS_ARGS, SERVICE_ENV)],
    ["a Gateway without its environment file", () => setMacPlist([...WRAPPED, ...PREVIOUS_ARGS])],
  ])("installs as before over %s", async (_name, arrange) => {
    arrange();
    await installMac();
    await expectRecreated();
  });

  it.each([
    ["start", startLaunchAgent, undefined],
    ["restart", restartLaunchAgent, { outcome: "completed" }],
    ["repair", repairLaunchAgentBootstrap, { ok: true, status: "repaired" }],
  ] as const)("lets %s run a Gateway whose environment file is gone", async (_n, run, expected) => {
    setMacPlist([...WRAPPED, ...defaultProgramArguments]);
    await expect(run(launchAgentControlFixture(MAC_ENV))).resolves.toEqual(expected);
  });

  it("installs other profiles as before", async () => {
    const env = { ...ENV, OPENCLAW_PROFILE: "work" };
    setNotLoaded();
    await installMac(env);
    expect(state.files.has(resolveLaunchAgentPlistPath(env))).toBe(true);
  });
});
