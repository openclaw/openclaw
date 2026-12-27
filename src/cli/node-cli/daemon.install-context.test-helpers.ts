import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi, type Mock } from "vitest";
import type { DaemonRuntimePinSnapshot } from "../../daemon/runtime-pin-types.js";
import type {
  GatewayServiceCommandConfig,
  GatewayServiceInstallArgs,
} from "../../daemon/service-types.js";
import { quoteCliArg } from "../quote-cli-arg.js";
import { findNodeServiceConfigMismatch, runNodeDaemonInstall } from "./daemon.js";

type ServiceMocks = {
  install: Mock<(args: GatewayServiceInstallArgs) => Promise<void>>;
  isLoaded: Mock<() => Promise<boolean>>;
  readCommand: Mock<() => Promise<GatewayServiceCommandConfig | null>>;
};

export function registerNodeSelectorCases({
  mocks,
  launcherDirs,
  installedPlan,
  pinSnapshotMock,
  runtimePin,
  NODE_RUNTIME_PATH,
}: {
  mocks: {
    service: ServiceMocks;
    runtime: { log: Mock<(line: string) => void>; error: Mock<(line: string) => void> };
  };
  launcherDirs: { make: (prefix: string) => string };
  installedPlan: () => GatewayServiceInstallArgs;
  pinSnapshotMock: Mock<() => DaemonRuntimePinSnapshot>;
  runtimePin: (executable: string) => DaemonRuntimePinSnapshot;
  NODE_RUNTIME_PATH: string;
}) {
  const directLaunch = [process.execPath, "/opt/openclaw/dist/index.js", "node", "run"];
  const wrapperLaunch = () => [
    path.join(launcherDirs.make("openclaw-node-launcher-"), "openclaw"),
    "node",
    "run",
  ];
  const relativeService = (
    base?: string,
    effective: string | null = base ?? null,
    launcher?: "working-directory",
  ) => {
    const definition = {
      programArguments: directLaunch,
      environment: { OPENCLAW_CONFIG_PATH: "./node.json" },
      workingDirectory: base && path.resolve(base),
    };
    return {
      ...definition,
      workingDirectory: effective ? path.resolve(effective) : undefined,
      managedDefinition: definition,
      ...(launcher ? { managedOverrides: { launcher } } : {}),
    };
  };

  it("keeps a config path read from an env file in that file", async () => {
    vi.stubEnv("OPENCLAW_CONFIG_PATH", "/srv/node/openclaw.json");
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [process.execPath, "/opt/openclaw/dist/index.js", "node", "run"],
      environment: { OPENCLAW_CONFIG_PATH: "/srv/node/openclaw.json" },
      environmentValueSources: { OPENCLAW_CONFIG_PATH: "file" },
    });
    await runNodeDaemonInstall({ force: true });
    expect(installedPlan().environment?.OPENCLAW_CONFIG_PATH).toBe("/srv/node/openclaw.json");
    expect(installedPlan().environmentValueSources?.OPENCLAW_CONFIG_PATH).toBe("file");
    expect(installedPlan().env.OPENCLAW_CONFIG_PATH).toBe("/srv/node/openclaw.json");
  });

  it("restores the PowerShell config path even if the node update fails", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const config = path.resolve("custom", "node.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", config);
    await runNodeDaemonInstall({ force: true });
    installedPlan();
    expect(mocks.runtime.log.mock.calls.join("\n")).toContain(
      `Update this node: & { $previous=$env:OPENCLAW_CONFIG_PATH; try { $env:OPENCLAW_CONFIG_PATH='${config}'; npx -y openclaw@latest node install --force } finally { $env:OPENCLAW_CONFIG_PATH=$previous } }`,
    );
  });

  it("prints a default config path that overrides the state directory's .env", async () => {
    const stateDir = launcherDirs.make("openclaw-node-dotenv-");
    writeFileSync(path.join(stateDir, ".env"), "OPENCLAW_CONFIG_PATH=/srv/node/openclaw.json\n");
    const defaultConfig = path.join(stateDir, "openclaw.json");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", defaultConfig);
    await runNodeDaemonInstall({ force: true });
    installedPlan();
    expect(mocks.runtime.log.mock.calls.join("\n")).toContain(
      `OPENCLAW_CONFIG_PATH=${quoteCliArg(defaultConfig)} npx -y openclaw@latest node install --force`,
    );
  });

  it("leaves a state directory mismatch to node install before connect pairs", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: { OPENCLAW_STATE_DIR: path.resolve("/srv/oc") },
    });
    await expect(findNodeServiceConfigMismatch()).resolves.toBeUndefined();
  });

  it("names the service-only settings a fresh install would drop", async () => {
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: {
        OPENCLAW_CONFIG_PATH: "/srv/node/openclaw.json",
        OPENCLAW_ALLOW_INSECURE_PRIVATE_WS: "1",
        CF_ACCESS_CLIENT_ID: "installed-id",
        CF_ACCESS_CLIENT_SECRET: "installed-secret",
      },
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = mocks.runtime.log.mock.calls.join("\n");
    expect(output).toContain(
      "set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in this shell, then run openclaw node uninstall",
    );
    expect(output).not.toMatch(/installed-id|installed-secret/u);
    expect(output).toContain("openclaw node install with OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1 set");
  });

  it("gives PowerShell and Command Prompt forms in the Windows refusal", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const config = path.resolve("Node Data", "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: [process.execPath, "/opt/openclaw/dist/index.js", "node", "run"],
      environment: { OPENCLAW_CONFIG_PATH: config },
    });
    await runNodeDaemonInstall({ force: true });
    expect(mocks.service.install).not.toHaveBeenCalled();
    const output = [...mocks.runtime.error.mock.calls, ...mocks.runtime.log.mock.calls].join("\n");
    expect(output).toContain(`$env:OPENCLAW_CONFIG_PATH = '${config}'`);
    expect(output).toContain(`set "OPENCLAW_CONFIG_PATH=${config}"`);
  });

  it.each<[string, () => { shell?: string; command: Partial<GatewayServiceCommandConfig> }]>([
    [
      "the service reaches the shell's state directory through a symlink",
      () => {
        const stateDir = launcherDirs.make("openclaw-node-state-");
        const link = path.join(launcherDirs.make("openclaw-node-link-"), "state");
        symlinkSync(stateDir, link);
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        return {
          shell: "",
          command: { programArguments: directLaunch, environment: { OPENCLAW_STATE_DIR: link } },
        };
      },
    ],
    [
      "the unit names the shell's config file through a symlink",
      () => {
        const dir = launcherDirs.make("openclaw-node-config-");
        writeFileSync(path.join(dir, "live.json"), "{}");
        symlinkSync(path.join(dir, "live.json"), path.join(dir, "seed.json"));
        return {
          shell: path.join(dir, "live.json"),
          command: {
            programArguments: directLaunch,
            environment: { OPENCLAW_CONFIG_PATH: path.join(dir, "seed.json") },
          },
        };
      },
    ],
    [
      "a saved wrapper may replace the unit's config path",
      () => ({
        command: {
          environment: {
            OPENCLAW_WRAPPER: "/opt/wrap/openclaw-node",
            OPENCLAW_CONFIG_PATH: "/srv/node/seed.json",
          },
        },
      }),
    ],
    [
      "a drop-in may replace the launch line",
      () => ({
        command: {
          environment: { OPENCLAW_CONFIG_PATH: "/srv/node/seed.json" },
          managedOverrides: { launcher: "command" },
        },
      }),
    ],
    [
      "a drop-in launches a wrapper",
      () => ({
        command: {
          programArguments: wrapperLaunch(),
          managedDefinition: { programArguments: directLaunch },
        },
      }),
    ],
    ["a relative config path has no working directory", () => ({ command: relativeService() })],
    [
      "a drop-in clears the working directory of a relative config path",
      () => ({ command: relativeService("/srv/base", null) }),
    ],
    [
      "a drop-in moves the working directory of a relative config path",
      () => ({ command: relativeService("/srv/base", "/srv/live") }),
    ],
    [
      "drop-ins may change the working directory of a relative config path",
      () => ({ command: relativeService("/srv/base", "/srv/base", "working-directory") }),
    ],
    [
      "the service resolves its relative config path to the shell's file",
      () => ({ shell: path.resolve("/home/pi/node.json"), command: relativeService("/home/pi") }),
    ],
    [
      "the state directory's .env sets the home for a home-relative path",
      () => {
        const stateDir = launcherDirs.make("openclaw-node-dotenv-");
        const home = launcherDirs.make("openclaw-node-home-");
        writeFileSync(
          path.join(stateDir, ".env"),
          `OPENCLAW_HOME=${home}\nOPENCLAW_CONFIG_PATH=~/node.json\n`,
        );
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        vi.stubEnv("OPENCLAW_HOME", home);
        return {
          shell: "~/node.json",
          command: {
            programArguments: directLaunch,
            environment: { OPENCLAW_STATE_DIR: stateDir },
          },
        };
      },
    ],
    [
      "gateway.env sets the config path",
      () => {
        const home = launcherDirs.make("openclaw-node-home-");
        mkdirSync(path.join(home, ".config", "openclaw"), { recursive: true });
        writeFileSync(
          path.join(home, ".config", "openclaw", "gateway.env"),
          "OPENCLAW_CONFIG_PATH=/srv/node/live.json\n",
        );
        vi.stubEnv("HOME", home);
        vi.stubEnv("OPENCLAW_HOME", undefined);
        vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
        return {
          command: { programArguments: directLaunch, environment: { HOME: home } },
        };
      },
    ],
  ])("reinstalls with the shell's config path when %s", async (_case, setup) => {
    const { shell = "/srv/node/live.json", command } = setup();
    vi.stubEnv("OPENCLAW_CONFIG_PATH", shell || undefined);
    pinSnapshotMock.mockReturnValue(runtimePin(NODE_RUNTIME_PATH));
    mocks.service.isLoaded.mockResolvedValue(true);
    mocks.service.readCommand.mockResolvedValue({
      programArguments: directLaunch,
      environment: {},
      ...command,
    });
    await runNodeDaemonInstall({ force: true });
    expect(installedPlan().env.OPENCLAW_CONFIG_PATH).toBe(shell || undefined);
  });
}
