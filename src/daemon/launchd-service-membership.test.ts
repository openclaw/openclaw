await vi.hoisted(() => import("./launchd-ancestry.test-support.js"));
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { GATEWAY_SERVICE_KIND, GATEWAY_SERVICE_MARKER } from "./constants.js";
import {
  ENV,
  DOMAIN,
  SERVICE_ID,
  EXTERNAL_PROCESS,
  GUI_UNAVAILABLE,
  nativeServiceMembership,
  getSelfAndAncestorPidsSync,
  launchdCallerPids,
  launchdRestartHandoffState,
  launchdSystemState,
  cleanStaleGatewayProcessesSync,
  inspectPortUsage,
  probePortUsage,
  installLaunchAgent,
  setLegacyGatewayLaunchAgentPlist,
  setLaunchAgentPlist,
  setGatewayPlist,
  setRemovalLaunchAgent,
  expectServiceCalls,
} from "./launchd-ancestry.test-support.js";
import {
  defaultLaunchAgentFixture,
  launchAgentControlFixture,
} from "./launchd-install.test-support.js";
import { LAUNCH_AGENT_ENV_WRAPPER_SHELL } from "./launchd-plist.js";
import { parseLaunchAgentEnabled } from "./launchd-runtime.js";
import { resolveLaunchAgentPlistPath } from "./launchd-service-files.js";
import { launchdTestState as state } from "./launchd-state.test-support.js";
import {
  disableCurrentOpenClawUpdateLaunchdJob,
  findStaleOpenClawUpdateLaunchdJobs,
  isLaunchAgentEnabled,
  isLaunchAgentLoaded,
  parkCurrentLaunchAgentForMaintenance,
  readLaunchAgentRuntime,
  restartLaunchAgent,
  stopLaunchAgent,
  uninstallLaunchAgent,
} from "./launchd.js";
const {
  scheduleDetachedLaunchdRestartHandoff: handoff,
  scheduleDetachedLaunchdMaintenancePark: park,
} = launchdRestartHandoffState;
const install = () => installLaunchAgent(defaultLaunchAgentFixture(ENV));
const control = (overrides?: Parameters<typeof launchAgentControlFixture>[1]) =>
  launchAgentControlFixture(ENV, overrides);

const PLIST = resolveLaunchAgentPlistPath(ENV);
it.each([
  ["program = /old/node", ["bootstrap", DOMAIN, PLIST]],
  ["", ["kickstart", "-k", SERVICE_ID]],
] as const)("restarts a staged Program when launchctl reports %j", async (program, expected) => {
  setLegacyGatewayLaunchAgentPlist(PLIST, ["<key>Program</key><string>/new/node</string>"]);
  state.printOutput = [program, "arguments = {", "\tnode", "\tgateway.js", "}"].join("\n");
  await restartLaunchAgent(control({ preserveDefinition: true }));
  expect(state.launchctlCalls).toContainEqual(expected);
});

it.each([
  ["WorkingDirectory", "<string>/new</string>", "working directory = /old"],
  ["KeepAlive", "<true/>", "properties = inferred program"],
  ["RunAtLoad", "<false/>", "properties = runatload | inferred program"],
])("reloads a preserved LaunchAgent when only %s changes", async (key, value, loaded) => {
  setLegacyGatewayLaunchAgentPlist(PLIST, [`<key>${key}</key>${value}`]);
  state.printOutput = `${loaded}\narguments = {\n\tnode\n\tgateway.js\n}`;
  await restartLaunchAgent(control({ preserveDefinition: true }));
  expect(state.launchctlCalls).toContainEqual(["bootstrap", DOMAIN, PLIST]);
});

it("does not mistake a co-located Gateway port for the node-host port during restart", async () => {
  const env = {
    ...ENV,
    OPENCLAW_SERVICE_KIND: "node",
    OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.node",
    OPENCLAW_GATEWAY_PORT: "18789",
  };
  setLaunchAgentPlist(env, "ai.openclaw.node", ["node", "node", "run", "--port", "18789"]);
  const stdout = new PassThrough();
  inspectPortUsage.mockResolvedValue({
    port: 18789,
    status: "busy",
    listeners: [{ pid: 9999, address: "TCP 127.0.0.1:18789 (LISTEN)" }],
    hints: [],
  });
  probePortUsage.mockResolvedValue("busy");
  const result = await withEnvAsync(EXTERNAL_PROCESS, () => restartLaunchAgent({ env, stdout }));
  expect(inspectPortUsage).not.toHaveBeenCalled();
  expect(cleanStaleGatewayProcessesSync).not.toHaveBeenCalled();
  expect(result).toEqual({ outcome: "completed" });
});

describe("launchd runtime parsing", () => {
  it.each([
    ['disabled services = {\n\t"other.service" => disabled\n}', true],
    ['disabled services = {\n\t"ai.openclaw.gateway" => unexpected\n}', "unrecognized state"],
  ] as const)("parses the LaunchAgent enabled override %j", (output, expected) => {
    const parse = () => parseLaunchAgentEnabled(output, "ai.openclaw.gateway");
    if (typeof expected === "string") {
      expect(parse).toThrow(expected);
    } else {
      expect(parse()).toBe(expected);
    }
  });

  it.each(["enabled", "loaded"] as const)(
    "fails closed when the %s state cannot be read",
    async (read) => {
      if (read === "enabled") {
        state.printDisabledError = "Operation not permitted";
        state.printDisabledCode = 1;
        await expect(isLaunchAgentEnabled({ env: ENV })).rejects.toThrow(
          "launchctl print-disabled failed: Operation not permitted",
        );
      } else {
        state.printError = "launchctl print permission denied";
        state.printFailuresRemaining = 1;
        await expect(isLaunchAgentLoaded({ env: ENV })).rejects.toMatchObject({
          reason: "launchd-gui-domain-unavailable",
        });
      }
    },
  );
});

describe("launchd runtime state", () => {
  it.runIf(process.platform === "darwin").each(["runtime", "enabled"] as const)(
    "bounds the %s read by the supplied deadline when launchctl blocks",
    async (read) => {
      const realFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const tempDir = await realFs.mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/openclaw-launchd-`);
      await realFs.writeFile(`${tempDir}/launchctl`, "#!/bin/sh\nexec /bin/sleep 2\n", {
        mode: 0o755,
      });
      state.realExecFile = true;

      try {
        await withEnvAsync({ PATH: `${tempDir}:${process.env.PATH ?? ""}` }, async () => {
          const startedAt = Date.now();
          if (read === "enabled") {
            await expect(
              isLaunchAgentEnabled({ env: { HOME: tempDir }, timeoutMs: 100 }),
            ).rejects.toThrow("launchctl print-disabled failed");
          } else {
            const runtime = await readLaunchAgentRuntime({ HOME: tempDir }, { timeoutMs: 100 });
            expect(runtime.status).toBe("unknown");
          }
          expect(Date.now() - startedAt).toBeLessThan(1_000);
        });
      } finally {
        state.realExecFile = false;
        await realFs.rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  const inspectionFailure = (detail: string, missingGuiSession?: true) => ({
    status: "unknown",
    detail,
    inspectionReason: "launchd-gui-domain-unavailable",
    ...(missingGuiSession ? { missingGuiSession } : {}),
  });
  it.each([
    [
      "installed but unloaded",
      true,
      true,
      'Bad request.\nCould not find service "ai.openclaw.gateway" in domain for user gui: 501',
      { status: "stopped" },
    ],
    ["missing GUI session", true, true, GUI_UNAVAILABLE, inspectionFailure(GUI_UNAVAILABLE, true)],
    [
      "unexpected inspection failure",
      true,
      true,
      "Operation not permitted\nwhile reading launchd state",
      inspectionFailure("Operation not permitted while reading launchd state"),
    ],
    ["missing job and plist", false, false, "", { status: "unknown", missingUnit: true }],
    [
      "system ownership even with a loaded user job",
      false,
      true,
      "",
      {
        status: "unknown",
        detail: "System LaunchDaemon system/ai.openclaw.gateway already owns this gateway label.",
        inspectionReason: "launchd-system-owned",
        systemLaunchDaemon: { status: "loaded", serviceTarget: "system/ai.openclaw.gateway" },
      },
    ],
  ] as const)("reports %s", async (_name, installed, loaded, error, expected) => {
    if (installed) {
      state.files.set(resolveLaunchAgentPlistPath(ENV), "<plist/>");
    }
    state.serviceLoaded = loaded;
    state.printError = error;
    state.printFailuresRemaining = error ? 1 : 0;
    if (!installed && loaded) {
      launchdSystemState.inspectSystemLaunchDaemonOwnership.mockResolvedValueOnce({
        status: "loaded",
        serviceTarget: "system/ai.openclaw.gateway",
      });
    }
    await expect(readLaunchAgentRuntime(ENV)).resolves.toEqual(expected);
  });
});

describe("launchctl list detection", () => {
  it("discovers stale OpenClaw updater jobs from launchctl list", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    state.listOutput = [
      "123 0 ai.openclaw.gateway",
      "- 127 ai.openclaw.update.2026.5.12",
      "- 0 ai.openclaw.manual-update.1717168800",
      "8142 0 ai.openclaw.update.2026.5.13-beta.1",
      "915 0 ai.openclaw.tayoun.update.20260625T201026-0400",
      "- 0 ai.openclaw.manual-updater.1717168800",
      "- 0 com.example.other",
    ].join("\n");
    const jobs = await findStaleOpenClawUpdateLaunchdJobs(ENV);

    expect(jobs).toEqual([
      { label: "ai.openclaw.manual-update.1717168800", lastExitStatus: 0 },
      { label: "ai.openclaw.update.2026.5.12", lastExitStatus: 127 },
      { label: "ai.openclaw.update.2026.5.13-beta.1", pid: 8142, lastExitStatus: 0 },
    ]);
  });

  const updater = "ai.openclaw.update.2026.5.12";
  const profileUpdater = "ai.openclaw.tayoun.update.20260625T201026-0400";
  const gateway = "ai.openclaw.dev.team.update.20260625T201026-0400";
  const envFile = `/Users/test/.openclaw-tayoun/service-env/${profileUpdater}.env`;
  const wrapper = `/Users/test/.openclaw-tayoun/service-env/${profileUpdater}-env-wrapper.sh`;
  const updateArgs = ["/opt/homebrew/bin/openclaw", "update", "--yes"];
  const gatewayArgs = ["/opt/homebrew/bin/openclaw", "gateway", "run"];
  const manualUpdater = "ai.openclaw.manual-update.1717168800";
  const acceptedProfile = [{ label: profileUpdater, pid: 4321, lastExitStatus: 0 }];
  const nativeProfile = { ...ENV, LAUNCH_JOB_LABEL: profileUpdater };
  const configuredUpdater = { XPC_SERVICE_NAME: "0", OPENCLAW_LAUNCHD_LABEL: updater };
  const gatewayProfile = { LAUNCH_JOB_LABEL: updater, OPENCLAW_PROFILE: "update.2026.5.12" };
  const handoffEnv = { ...ENV, OPENCLAW_UPDATE_RUN_HANDOFF: "1" };
  const nodeUpdateArgs = ["/usr/local/bin/node", "/opt/openclaw/openclaw.mjs", "update", "--yes"];
  const gatewayMarker = {
    LAUNCH_JOB_LABEL: updater,
    OPENCLAW_LAUNCHD_LABEL: updater,
    OPENCLAW_SERVICE_MARKER: "openclaw",
    OPENCLAW_SERVICE_KIND: "gateway",
  };
  type ScanJob = [label: string, pid: number | undefined, args?: string[]];
  function scanCase(
    name: string,
    jobs: ScanJob[],
    expected: { label: string; pid?: number; lastExitStatus: number }[],
    env: NodeJS.ProcessEnv = ENV,
    generatedMarker = false,
  ) {
    return { name, jobs, expected, env, generatedMarker };
  }
  it.runIf(process.platform === "darwin").each([
    scanCase(
      "profile commands require an OpenClaw update command",
      [
        [profileUpdater, 4321, [...updateArgs, "--json"]],
        [gateway, 9876, gatewayArgs],
        ["ai.openclaw.fake.update.1", 2468, ["/bin/echo", "update", "--yes"]],
        ["ai.openclaw.helper.update.1", 1357, ["openclaw-helper", "update", "--yes"]],
      ],
      acceptedProfile,
    ),
    scanCase(
      "generated environment marker confirms an updater",
      [[profileUpdater, 4321, [LAUNCH_AGENT_ENV_WRAPPER_SHELL, wrapper, envFile, ...gatewayArgs]]],
      acceptedProfile,
      ENV,
      true,
    ),
    scanCase("scanner marker cannot confirm a different job", [[gateway, 9876, gatewayArgs]], [], {
      ...ENV,
      OPENCLAW_UPDATE_RUN_HANDOFF: "1",
    }),
    scanCase(
      "current gateway labels cannot become stale update jobs",
      [
        [manualUpdater, undefined],
        ["ai.openclaw.manual-update.profile", 812],
        ["ai.openclaw.manual-update.custom-label", 913],
      ],
      [{ label: manualUpdater, lastExitStatus: 0 }],
      {
        OPENCLAW_PROFILE: "manual-update.profile",
        OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.manual-update.custom-label",
        OPENCLAW_SERVICE_MARKER: GATEWAY_SERVICE_MARKER,
        OPENCLAW_SERVICE_KIND: GATEWAY_SERVICE_KIND,
      },
    ),
  ])(
    "discovers only confirmed stale jobs: $name",
    async ({ env, jobs, generatedMarker, expected }) => {
      state.listOutput = jobs.map(([label, pid]) => `${pid ?? "-"} 0 ${label}`).join("\n");
      for (const [label, , args] of jobs) {
        if (args) {
          setLaunchAgentPlist(env, label, args);
        }
      }
      if (generatedMarker) {
        state.files.set(envFile, "export OPENCLAW_UPDATE_RUN_HANDOFF='1'\n");
      }
      await expect(findStaleOpenClawUpdateLaunchdJobs(env)).resolves.toEqual(expected);
    },
  );
  it
    .runIf(process.platform === "darwin")
    .each<[name: string, env: NodeJS.ProcessEnv, args: string[] | undefined, disabled: boolean]>([
      ["native label", { LAUNCH_JOB_LABEL: updater }, undefined, true],
      ["configured updater", configuredUpdater, undefined, true],
      ["gateway profile", gatewayProfile, undefined, false],
      ["gateway marker", gatewayMarker, undefined, false],
      ["profile Node command", nativeProfile, nodeUpdateArgs, true],
      [
        "native handoff marker",
        { ...nativeProfile, OPENCLAW_UPDATE_RUN_HANDOFF: "1" },
        undefined,
        true,
      ],
      [
        "unconfirmed configured handoff",
        { ...handoffEnv, OPENCLAW_LAUNCHD_LABEL: gateway },
        gatewayArgs,
        false,
      ],
      [
        "confirmed configured handoff",
        { ...handoffEnv, OPENCLAW_LAUNCHD_LABEL: profileUpdater },
        updateArgs,
        true,
      ],
      ["unconfirmed profile gateway", nativeProfile, gatewayArgs, false],
    ])("disarms only confirmed updater jobs: %s", async (_name, env, args, disabled) => {
    const label = expectDefined(
      env.LAUNCH_JOB_LABEL ?? env.OPENCLAW_LAUNCHD_LABEL,
      "updater label",
    );
    if (args) {
      setLaunchAgentPlist(ENV, label, args);
    }
    await expect(disableCurrentOpenClawUpdateLaunchdJob(env)).resolves.toBe(disabled);
    if (disabled) {
      expect(state.launchctlCalls).toContainEqual(["disable", `${DOMAIN}/${label}`]);
      expect(state.launchctlCalls.map(([command]) => command)).not.toContain("remove");
    } else {
      expect(state.launchctlCalls).toEqual([]);
    }
  });
});

it("does not park an external LaunchAgent", async () => {
  await withEnvAsync(EXTERNAL_PROCESS, async () => {
    using _ = vi.spyOn(process, "env", "get").mockReturnValue(ENV);
    await expect(parkCurrentLaunchAgentForMaintenance()).resolves.toBe(false);
  });

  expectServiceCalls("print");
  expect(park).not.toHaveBeenCalled();
});

describe("launchd process ancestry guards", () => {
  const markService = (label = "ai.openclaw.gateway", xpc = "0") => {
    for (const [key, value] of Object.entries({
      XPC_SERVICE_NAME: xpc,
      OPENCLAW_SERVICE_MARKER: GATEWAY_SERVICE_MARKER,
      OPENCLAW_SERVICE_KIND: GATEWAY_SERVICE_KIND,
      OPENCLAW_LAUNCHD_LABEL: label,
    })) {
      vi.stubEnv(key, value);
    }
  };
  beforeEach(() => {
    for (const key of Object.keys(EXTERNAL_PROCESS)) {
      vi.stubEnv(key, undefined);
    }
  });
  const installOrUninstall = (action: "install" | "uninstall") =>
    action === "install" ? install() : uninstallLaunchAgent(control());
  it.each(["install", "uninstall"] as const)(
    "allows external %s with inherited service markers",
    async (action) => {
      if (action === "uninstall") {
        setRemovalLaunchAgent();
      } else {
        setGatewayPlist();
      }
      markService("ai.openclaw.gateway", "ai.openclaw.gateway");
      await expect(installOrUninstall(action)).resolves.not.toThrow();
    },
  );

  it.each([
    ["a Gateway ancestor", true, 4242],
    ["an external caller", false, 4242],
    ["a service PID matching the host PID", false, process.pid],
    ["a service PID matching the host parent PID", false, process.ppid],
  ] as const)("restarts with %s", async (_name, inside, servicePid) => {
    state.printOutput = ["state = running", `pid = ${servicePid}`].join("\n");
    if (inside) {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
    }

    const result = await restartLaunchAgent(control());

    if (inside) {
      expect(result).toEqual({ outcome: "scheduled" });
      expect(handoff).toHaveBeenCalledWith({
        env: ENV,
        mode: "kickstart",
        waitForPid: process.pid,
      });
      expectServiceCalls("print", "print");
      expect(cleanStaleGatewayProcessesSync).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ outcome: "completed" });
      expect(handoff).not.toHaveBeenCalled();
      expectServiceCalls("print", "print", "enable", ["kickstart", "-k"]);
    }
  });

  it.each([false, true])("refuses stop with a Gateway ancestor (disable: %s)", async (disable) => {
    getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));

    await expect(stopLaunchAgent(control({ disable }))).rejects.toThrow(
      "Refusing to stop LaunchAgent ai.openclaw.gateway from inside the same launchd service",
    );

    expectServiceCalls("print");
  });

  it("parks without env markers when the Gateway is an ancestor with matching instance identity", async () => {
    getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
    setGatewayPlist();

    using _ = vi.spyOn(process, "env", "get").mockReturnValue(ENV);
    await expect(parkCurrentLaunchAgentForMaintenance({ port: 18789 })).resolves.toBe(true);

    expectServiceCalls("print", "disable");
    expect(park).toHaveBeenCalledWith({
      env: ENV,
      waitForPid: process.pid,
    });
  });

  it("parks directly when the refusing process is the LaunchAgent job PID without a plist", async () => {
    state.printOutput = ["state = running", `pid = ${process.pid}`].join("\n");
    getSelfAndAncestorPidsSync.mockReturnValue(new Set([process.pid]));

    using _ = vi.spyOn(process, "env", "get").mockReturnValue(ENV);
    await expect(parkCurrentLaunchAgentForMaintenance()).resolves.toBe(true);

    expectServiceCalls("print", "disable");
    expect(park).toHaveBeenCalledWith({
      env: ENV,
      waitForPid: process.pid,
    });
  });

  it.each([
    [
      "different state dir",
      { ...ENV, OPENCLAW_STATE_DIR: "/tmp/scratch-gateway" },
      { port: 18789 },
    ],
    [
      "different config path",
      { ...ENV, OPENCLAW_CONFIG_PATH: "/tmp/scratch-gateway/openclaw.json" },
      { port: 18789 },
    ],
    [
      "different HOME",
      { HOME: "/tmp/scratch-home", OPENCLAW_STATE_DIR: "/tmp/scratch-home/.openclaw" },
      { port: 29674 },
    ],
    ["different port", ENV, { port: 29674 }],
  ] as const)(
    "refuses to park a parent LaunchAgent from a separately configured descendant (%s)",
    async (_case, descendantEnv, options) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist([
        "/usr/local/bin/node",
        "/opt/openclaw/dist/index.js",
        "gateway",
        "--port",
        "18789",
      ]);

      using _ = vi.spyOn(process, "env", "get").mockReturnValue(descendantEnv);
      await expect(parkCurrentLaunchAgentForMaintenance(options)).resolves.toBe(false);

      expectServiceCalls("print");
      expect(park).not.toHaveBeenCalled();
    },
  );

  it("refuses to park a parent LaunchAgent when descendant state differs even without a readable plist", async () => {
    getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));

    using _ = vi
      .spyOn(process, "env", "get")
      .mockReturnValue({ ...ENV, OPENCLAW_STATE_DIR: "/tmp/scratch-gateway" });
    await expect(parkCurrentLaunchAgentForMaintenance()).resolves.toBe(false);

    expectServiceCalls("print");
    expect(park).not.toHaveBeenCalled();
  });

  const writeRealAndFixtureDotEnv = (filePath: string, body: string) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, body);
    const resolved = fs.realpathSync(filePath);
    const target = state.resolveFsPath?.(resolved);
    if (target && target !== resolved) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    }
  };

  async function expectDescendantParking(
    env: NodeJS.ProcessEnv,
    port: number,
    shouldPark: boolean,
  ) {
    using _ = vi.spyOn(process, "env", "get").mockReturnValue(env);
    await expect(parkCurrentLaunchAgentForMaintenance({ port })).resolves.toBe(shouldPark);
    if (shouldPark) {
      expectServiceCalls("print", "disable");
      expect(park).toHaveBeenCalledWith({ env, waitForPid: process.pid });
    } else {
      expectServiceCalls("print");
      expect(park).not.toHaveBeenCalled();
    }
  }

  it("parks a managed descendant whose state dir is selected by trusted startup dotenv", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-launchd-dotenv-"));
    try {
      const configPath = path.join(tempDir, "openclaw.json");
      const selectedStateDir = path.join(tempDir, "selected-state");
      const dotEnvPath = path.join(tempDir, ".env");
      const dotEnvBody = `OPENCLAW_STATE_DIR=${selectedStateDir}\n`;
      writeRealAndFixtureDotEnv(dotEnvPath, dotEnvBody);

      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(
        ["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway", "--port", "18789"],
        { HOME: "/Users/test", OPENCLAW_CONFIG_PATH: configPath },
      );

      const descendantEnv = {
        ...ENV,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_STATE_DIR: selectedStateDir,
      };
      using _ = vi.spyOn(process, "env", "get").mockReturnValue(descendantEnv);
      await expect(parkCurrentLaunchAgentForMaintenance({ port: 18789 })).resolves.toBe(true);

      expectServiceCalls("print", "disable");
      expect(park).toHaveBeenCalledWith({
        env: descendantEnv,
        waitForPid: process.pid,
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["matching config-selected state", "/Users/test/selected-state", true],
    ["different scratch state", "/tmp/scratch-gateway", false],
  ] as const)(
    "resolves config-selected state dir before deciding whether to park (%s)",
    async (_case, descendantStateDir, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(
        ["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway", "--port", "18789"],
        { HOME: "/Users/test" },
      );
      state.files.set(
        "/Users/test/.openclaw/openclaw.json",
        JSON.stringify({
          env: {
            vars: {
              OPENCLAW_STATE_DIR: "/Users/test/selected-state",
            },
          },
        }),
      );

      const descendantEnv = { ...ENV, OPENCLAW_STATE_DIR: descendantStateDir };
      await expectDescendantParking(descendantEnv, 18789, shouldPark);
    },
  );

  it.each([
    ["matching included config state", true],
    ["different scratch state", false],
  ] as const)(
    "resolves $include config selectors before deciding whether to park (%s)",
    async (_case, shouldPark) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-launchd-include-"));
      try {
        const configPath = path.join(tempDir, "openclaw.json");
        const includePath = path.join(tempDir, "env.json5");
        const selectedStateDir = path.join(tempDir, "selected-state");
        const configBody = JSON.stringify({ env: { $include: "./env.json5" } });
        const includeBody = `{ vars: { OPENCLAW_STATE_DIR: ${JSON.stringify(selectedStateDir)} } }\n`;
        fs.writeFileSync(configPath, configBody);
        fs.writeFileSync(includePath, includeBody);
        state.files.set(configPath, configBody);

        getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
        setGatewayPlist(
          ["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway", "--port", "18789"],
          { HOME: "/Users/test", OPENCLAW_CONFIG_PATH: configPath },
        );

        const descendantEnv = {
          ...ENV,
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_STATE_DIR: shouldPark ? selectedStateDir : "/tmp/scratch-gateway",
        };
        await expectDescendantParking(descendantEnv, 18789, shouldPark);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["matching external include-root state", true],
    ["different scratch state", false],
  ] as const)(
    "honors loaded job OPENCLAW_INCLUDE_ROOTS when resolving $include selectors (%s)",
    async (_case, shouldPark) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-launchd-inc-roots-"));
      try {
        const configDir = path.join(tempDir, "config");
        const sharedDir = path.join(tempDir, "shared-config");
        fs.mkdirSync(configDir, { recursive: true });
        fs.mkdirSync(sharedDir, { recursive: true });
        const configPath = path.join(configDir, "openclaw.json");
        const includePath = path.join(sharedDir, "env.json5");
        const selectedStateDir = path.join(tempDir, "selected-state");
        const configBody = JSON.stringify({ env: { $include: "../shared-config/env.json5" } });
        const includeBody = `{ vars: { OPENCLAW_STATE_DIR: ${JSON.stringify(selectedStateDir)} } }\n`;
        fs.writeFileSync(configPath, configBody);
        fs.writeFileSync(includePath, includeBody);
        state.files.set(configPath, configBody);

        getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
        setGatewayPlist(
          ["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway", "--port", "18789"],
          {
            HOME: "/Users/test",
            OPENCLAW_CONFIG_PATH: configPath,
            OPENCLAW_INCLUDE_ROOTS: sharedDir,
          },
        );

        const descendantEnv = {
          ...ENV,
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_STATE_DIR: shouldPark ? selectedStateDir : "/tmp/scratch-gateway",
        };
        await expectDescendantParking(descendantEnv, 18789, shouldPark);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["matching templated state", true],
    ["different scratch state", false],
  ] as const)(
    "expands environment templates in config selectors before comparing (%s)",
    async (_case, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(
        ["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway", "--port", "18789"],
        { HOME: "/Users/test" },
      );
      state.files.set(
        "/Users/test/.openclaw/openclaw.json",
        JSON.stringify({
          env: {
            vars: {
              OPENCLAW_STATE_DIR: "${HOME}/selected-state",
            },
          },
        }),
      );

      const descendantEnv = {
        ...ENV,
        OPENCLAW_STATE_DIR: shouldPark ? "/Users/test/selected-state" : "/tmp/scratch-gateway",
      };
      await expectDescendantParking(descendantEnv, 18789, shouldPark);
    },
  );

  it.each([
    ["matching selected-target port", 19789, true],
    ["superseded-dotenv port", 18789, false],
  ] as const)(
    "discards superseded dotenv non-selector values when following a selected target (%s)",
    async (_case, port, shouldPark) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-launchd-superseded-"));
      try {
        const defaultStateDir = path.join(tempDir, ".openclaw");
        const selectedStateDir = path.join(tempDir, "selected-state");
        writeRealAndFixtureDotEnv(
          path.join(defaultStateDir, ".env"),
          `OPENCLAW_STATE_DIR=${selectedStateDir}\nOPENCLAW_GATEWAY_PORT=18789\n`,
        );
        writeRealAndFixtureDotEnv(
          path.join(selectedStateDir, ".env"),
          "OPENCLAW_GATEWAY_PORT=19789\n",
        );

        getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
        setGatewayPlist(["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"], {
          HOME: "/Users/test",
          OPENCLAW_HOME: tempDir,
        });

        const descendantEnv = {
          ...ENV,
          OPENCLAW_HOME: tempDir,
          OPENCLAW_STATE_DIR: selectedStateDir,
          OPENCLAW_GATEWAY_PORT: String(port),
        };
        await expectDescendantParking(descendantEnv, port, shouldPark);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["matching job working directory", "prod", true],
    ["different descendant cwd", "scratch", false],
  ] as const)(
    "resolves relative job selectors against loaded WorkingDirectory (%s)",
    async (_case, cwdKind, shouldPark) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-launchd-workdir-"));
      try {
        const prodDir = path.join(tempDir, "prod");
        const scratchDir = path.join(tempDir, "scratch");
        fs.mkdirSync(prodDir, { recursive: true });
        fs.mkdirSync(scratchDir, { recursive: true });

        getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
        setGatewayPlist(["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"], {
          HOME: "/Users/test",
          OPENCLAW_STATE_DIR: "./state",
        });
        state.printOutput = [
          "state = running",
          "pid = 4242",
          `working directory = ${prodDir}`,
          "arguments = {",
          "\t/usr/local/bin/node",
          "\t/opt/openclaw/dist/index.js",
          "\tgateway",
          "}",
          "environment = {",
          "\tHOME => /Users/test",
          "\tOPENCLAW_STATE_DIR => ./state",
          "}",
        ].join("\n");

        const cwdSpy = vi
          .spyOn(process, "cwd")
          .mockReturnValue(cwdKind === "prod" ? prodDir : scratchDir);
        try {
          const descendantEnv = {
            ...ENV,
            OPENCLAW_STATE_DIR: "./state",
          };
          await expectDescendantParking(descendantEnv, 18789, shouldPark);
        } finally {
          cwdSpy.mockRestore();
        }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["matching root cwd", "/", true],
    ["different descendant cwd", "/tmp/scratch", false],
  ] as const)(
    "defaults omitted WorkingDirectory to native root when resolving relative selectors (%s)",
    async (_case, descendantCwd, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"], {
        HOME: "/Users/test",
        OPENCLAW_STATE_DIR: "Users/test/prod-state",
      });
      state.printOutput = [
        "state = running",
        "pid = 4242",
        "arguments = {",
        "\t/usr/local/bin/node",
        "\t/opt/openclaw/dist/index.js",
        "\tgateway",
        "}",
        "environment = {",
        "\tHOME => /Users/test",
        "\tOPENCLAW_STATE_DIR => Users/test/prod-state",
        "}",
      ].join("\n");

      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(descendantCwd);
      try {
        const descendantEnv = {
          ...ENV,
          OPENCLAW_STATE_DIR: "Users/test/prod-state",
        };
        await expectDescendantParking(descendantEnv, 18789, shouldPark);
      } finally {
        cwdSpy.mockRestore();
      }
    },
  );

  it.each([
    ["matching loaded root cwd", "/", true],
    ["matching only edited saved WorkingDirectory", "/tmp/scratch", false],
  ] as const)(
    "ignores saved-only WorkingDirectory edits when loaded job omits WorkingDirectory (%s)",
    async (_case, descendantCwd, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setLegacyGatewayLaunchAgentPlist(
        PLIST,
        ["    <key>WorkingDirectory</key>", "    <string>/tmp/scratch</string>"],
        ["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"],
      );
      state.printOutput = [
        "state = running",
        "pid = 4242",
        "arguments = {",
        "\t/usr/local/bin/node",
        "\t/opt/openclaw/dist/index.js",
        "\tgateway",
        "}",
        "environment = {",
        "\tHOME => /Users/test",
        "\tOPENCLAW_STATE_DIR => Users/test/prod-state",
        "}",
      ].join("\n");

      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(descendantCwd);
      try {
        const descendantEnv = {
          ...ENV,
          OPENCLAW_STATE_DIR: "Users/test/prod-state",
        };
        await expectDescendantParking(descendantEnv, 18789, shouldPark);
      } finally {
        cwdSpy.mockRestore();
      }
    },
  );

  it.each([
    ["config gateway.port", JSON.stringify({ gateway: { port: 18789 } }), 29674, false],
    ["default gateway port without config", null, 29674, false],
    ["matching config gateway.port", JSON.stringify({ gateway: { port: 18789 } }), 18789, true],
  ] as const)(
    "compares config-selected and default Gateway ports (%s)",
    async (_case, configBody, descendantPort, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"], {
        HOME: "/Users/test",
      });
      if (configBody) {
        state.files.set("/Users/test/.openclaw/openclaw.json", configBody);
      }

      const descendantEnv = { HOME: "/Users/test" };
      await expectDescendantParking(descendantEnv, descendantPort, shouldPark);
    },
  );

  it.each([
    [
      "matching command-line profile child",
      {
        HOME: "/Users/test",
        OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.gateway",
        OPENCLAW_PROFILE: "ops",
        OPENCLAW_STATE_DIR: "/Users/test/.openclaw-ops",
        OPENCLAW_CONFIG_PATH: "/Users/test/.openclaw-ops/openclaw.json",
      },
      true,
    ],
    ["unrelated default-profile descendant", { HOME: "/Users/test" }, false],
  ] as const)(
    "applies the loaded command's --profile before comparing job identity (%s)",
    async (_case, descendantEnvBase, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(
        [
          "/usr/local/bin/node",
          "/opt/openclaw/dist/index.js",
          "--profile",
          "ops",
          "gateway",
          "--port",
          "19789",
        ],
        { HOME: "/Users/test" },
      );

      const descendantEnv = { ...descendantEnvBase };
      await expectDescendantParking(descendantEnv, 19789, shouldPark);
    },
  );

  it.each([
    [18789, true],
    [29674, false],
  ] as const)(
    "ignores config-adjacent dotenv for an explicit state directory when parking on %i",
    async (port, shouldPark) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-launchd-config-"));
      try {
        const configPath = path.join(tempDir, "openclaw.json");
        const env = {
          HOME: "/Users/test",
          OPENCLAW_STATE_DIR: path.join(tempDir, "prod"),
          OPENCLAW_CONFIG_PATH: configPath,
        };
        writeRealAndFixtureDotEnv(path.join(tempDir, ".env"), "OPENCLAW_GATEWAY_PORT=29674\n");
        state.files.set(configPath, JSON.stringify({ gateway: { port: 18789 } }));
        getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
        setGatewayPlist(["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"], env);
        await expectDescendantParking(env, port, shouldPark);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["matching child", "/Users/test/prod", true, true],
    ["default-state descendant", undefined, true, false],
    ["missing environment file", undefined, false, false],
  ] as const)(
    "uses the loaded wrapper for parking without a saved plist (%s)",
    async (_case, stateDir, hasFile, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      const prefix = "/Users/test/prod/service-env/ai.openclaw.gateway";
      if (hasFile) {
        state.files.set(`${prefix}.env`, "export OPENCLAW_STATE_DIR='/Users/test/prod'\n");
      }
      state.printOutput = [
        "state = running",
        "pid = 4242",
        "arguments = {",
        `\t${LAUNCH_AGENT_ENV_WRAPPER_SHELL}`,
        `\t${prefix}-env-wrapper.sh`,
        `\t${prefix}.env`,
        "\t/usr/local/bin/node",
        "\t/opt/openclaw/dist/index.js",
        "\tgateway",
        "}",
      ].join("\n");
      await expectDescendantParking({ ...ENV, OPENCLAW_STATE_DIR: stateDir }, 18789, shouldPark);
    },
  );

  it.each([
    ["matching loaded job state", "/Users/test/prod", true, "app.mode => test"],
    ["matching only the edited saved plist", "/Users/test/next", false, "app.mode => test"],
    [
      "duplicate loaded selectors",
      "/Users/test/next",
      false,
      "OPENCLAW_STATE_DIR => /Users/test/next",
    ],
  ] as const)(
    "keeps loaded job identity authoritative over an edited saved plist (%s)",
    async (_case, stateDir, shouldPark, extraEntry) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(
        ["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway", "--port", "18789"],
        { HOME: "/Users/test", OPENCLAW_STATE_DIR: "/Users/test/next" },
      );
      state.printOutput = [
        "state = running",
        "pid = 4242",
        "arguments = {",
        "\t/usr/local/bin/node",
        "\t/opt/openclaw/dist/index.js",
        "\tgateway",
        "\t--port",
        "\t18789",
        "}",
        "environment = {",
        "\tHOME => /Users/test",
        `\t${extraEntry}`,
        "\tOPENCLAW_STATE_DIR => /Users/test/prod",
        "}",
      ].join("\n");

      const descendantEnv = { ...ENV, OPENCLAW_STATE_DIR: stateDir };
      await expectDescendantParking(descendantEnv, 18789, shouldPark);
    },
  );

  it.each([
    ["unrelated default-target descendant", "/Users/test/.openclaw", 18789, false],
    ["genuine inherited-target descendant", "/Users/test/prod", 19789, true],
  ] as const)(
    "includes inherited launchd selectors when comparing job identity (%s)",
    async (_case, stateDir, port, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"], {
        HOME: "/Users/test",
      });
      state.printOutput = [
        "state = running",
        "pid = 4242",
        "arguments = {",
        "\t/usr/local/bin/node",
        "\t/opt/openclaw/dist/index.js",
        "\tgateway",
        "}",
        "default environment = {",
        "\tOPENCLAW_STATE_DIR => /Users/test/default-fallback",
        "\tOPENCLAW_GATEWAY_PORT => 18789",
        "}",
        "inherited environment = {",
        "\tOPENCLAW_STATE_DIR => /Users/test/prod",
        "\tOPENCLAW_GATEWAY_PORT => 19789",
        "}",
        "environment = {",
        "\tHOME => /Users/test",
        "}",
      ].join("\n");

      const descendantEnv = { ...ENV, OPENCLAW_STATE_DIR: stateDir };
      await expectDescendantParking(descendantEnv, port, shouldPark);
    },
  );

  it.each([
    ["inherited port overridden by explicit env", 19789, false],
    ["explicit port wins over inherited env", 20789, true],
  ] as const)(
    "lets explicit launchd environment override inherited and default selectors while validating the saved plist (%s)",
    async (_case, port, shouldPark) => {
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      setGatewayPlist(["/usr/local/bin/node", "/opt/openclaw/dist/index.js", "gateway"], {
        HOME: "/Users/test",
        OPENCLAW_GATEWAY_PORT: "20789",
      });
      state.printOutput = [
        "state = running",
        "pid = 4242",
        "arguments = {",
        "\t/usr/local/bin/node",
        "\t/opt/openclaw/dist/index.js",
        "\tgateway",
        "}",
        "default environment = {",
        "\tOPENCLAW_GATEWAY_PORT => 18789",
        "}",
        "inherited environment = {",
        "\tOPENCLAW_STATE_DIR => /Users/test/prod",
        "\tOPENCLAW_GATEWAY_PORT => 19789",
        "}",
        "environment = {",
        "\tHOME => /Users/test",
        "\tOPENCLAW_GATEWAY_PORT => 20789",
        "}",
      ].join("\n");

      const prodEnv = { ...ENV, OPENCLAW_STATE_DIR: "/Users/test/prod" };
      await expectDescendantParking(prodEnv, port, shouldPark);
    },
  );

  it.each(["install", "uninstall"] as const)(
    "refuses %s without env markers with a Gateway ancestor",
    async (action) => {
      state.serviceStates.set(SERVICE_ID, "running");
      getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
      const previous = setGatewayPlist();

      await expect(installOrUninstall(action)).rejects.toThrow(
        `Refusing to ${action} LaunchAgent ai.openclaw.gateway from inside ai.openclaw.gateway`,
      );

      expect(state.fileWrites).toEqual([]);
      expect(state.files.get(resolveLaunchAgentPlistPath(ENV))).toBe(previous);
      expectServiceCalls("print");
    },
  );

  it("refuses legacy Gateway install after probing target first", async () => {
    const legacyServiceId = `${DOMAIN}/ai.openclaw.legacy-gateway`;
    state.serviceStates.set(SERVICE_ID, "not-loaded");
    state.serviceStates.set(legacyServiceId, "running");
    getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));

    vi.stubEnv("OPENCLAW_LAUNCHD_LABEL", "ai.openclaw.legacy-gateway");
    await expect(install()).rejects.toThrow(
      "Refusing to install LaunchAgent ai.openclaw.gateway from inside ai.openclaw.legacy-gateway",
    );

    expect(state.fileWrites).toEqual([]);
    expect(state.launchctlCalls).toEqual([
      ["print", SERVICE_ID],
      ["print", legacyServiceId],
    ]);
  });
});

describe("LaunchAgent service membership", () => {
  beforeEach(() => vi.stubEnv("LAUNCH_JOB_LABEL", "ai.openclaw.gateway"));
  const restart = () => restartLaunchAgent(control());
  it.each([
    ["synchronous", { ok: false, error: "spawn failed" }, "spawn failed"],
    ["asynchronous", { ok: true, value: Promise.resolve(false) }, "helper failed to spawn"],
  ] as const)("surfaces %s detached handoff failures", async (_failure, result, reason) => {
    const stdout = new PassThrough();
    const onMutation = vi.fn();
    nativeServiceMembership.mockReturnValue("inside");
    handoff.mockReturnValue(result);

    await expect(restartLaunchAgent({ env: ENV, stdout, onMutation })).rejects.toThrow(
      `launchd restart handoff failed: ${reason}`,
    );
    expect(onMutation).not.toHaveBeenCalled();
    expect(stdout.read()?.toString() ?? "").not.toContain("Scheduled LaunchAgent restart");
  });

  it.each(["inside", "unknown"] as const)(
    "refuses install before mutation with %s service membership",
    async (membership) => {
      state.serviceStates.set(SERVICE_ID, "running");
      nativeServiceMembership.mockReturnValue(membership);
      const previous = setGatewayPlist();
      await expect(install()).rejects.toThrow(
        membership === "unknown"
          ? "Native Gateway service membership could not be verified"
          : "Refusing to install LaunchAgent ai.openclaw.gateway from inside ai.openclaw.gateway",
      );
      expect(state.fileWrites).toEqual([]);
      expect(state.files.get(resolveLaunchAgentPlistPath(ENV))).toBe(previous);
      expectServiceCalls(["print"]);
    },
  );

  it("re-enables the LaunchAgent when the maintenance handoff cannot spawn", async () => {
    getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
    setGatewayPlist();
    state.disableCode = 0;
    park.mockReturnValueOnce({
      ok: true,
      value: Promise.resolve(false),
    });

    using _ = vi.spyOn(process, "env", "get").mockReturnValue(ENV);
    await expect(parkCurrentLaunchAgentForMaintenance()).rejects.toThrow(
      "helper failed to spawn; restored launchd enable state",
    );
    expectServiceCalls(["print"], ["disable"], ["enable"]);
  });

  it("hands plist reload off when current LaunchAgent needs rewritten paths", async () => {
    getSelfAndAncestorPidsSync.mockReturnValue(new Set([...launchdCallerPids, 4242]));
    const plistPath = resolveLaunchAgentPlistPath(ENV);
    setLegacyGatewayLaunchAgentPlist(plistPath, [
      "    <key>StandardOutPath</key>",
      "    <string>/Users/test/.openclaw-default/logs/gateway.log</string>",
    ]);

    await expect(restart()).resolves.toEqual({ outcome: "scheduled" });
    expect(handoff).toHaveBeenCalledWith({
      env: ENV,
      mode: "reload",
      waitForPid: process.pid,
    });
    expect(state.files.get(plistPath)).toContain("/Users/test/Library/Logs/openclaw/gateway.log");
    expectServiceCalls(["print"]);
  });
});
