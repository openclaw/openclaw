import fs from "node:fs/promises";
import path from "node:path";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtraGatewayService, GatewayServiceInventory } from "../daemon/inspect.js";
import type { LaunchctlResult } from "../daemon/launchd-exec.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  makeDoctorIo,
  makeDoctorPrompts,
  pinSnapshotMock,
} from "./doctor-gateway-runtime.test-utils.js";
import {
  detectExtraGatewayServiceIssues,
  maybeScanExtraGatewayServices,
} from "./doctor-gateway-services.js";
import {
  mocks,
  mockProcessPlatform,
  expectNoteContaining,
  expectNoNoteContaining,
} from "./doctor-gateway-services.native.test-support.js";
import { createDoctorPrompter } from "./doctor-prompter.js";
import { formatServiceRepairDeferredNote } from "./doctor-service-repair-policy.js";

await vi.hoisted(() => import("./doctor-gateway-services.native.test-support.js"));

const originalPlatform = process.platform;

const LEGACY_MAC_LABEL = "com.clawdbot.gateway";
const LEGACY_MAC_PLIST = `/Users/test/Library/LaunchAgents/${LEGACY_MAC_LABEL}.plist`;

function inventory(
  services: ExtraGatewayService[],
  errors: GatewayServiceInventory["errors"] = [],
) {
  mocks.findExtraGatewayServices.mockResolvedValue({ services, errors });
}
function fileService(
  platform: "darwin" | "linux",
  label: string,
  scope: "user" | "system" = "user",
  legacy = false,
): ExtraGatewayService {
  const directory =
    platform === "darwin"
      ? "/Users/test/Library/LaunchAgents"
      : scope === "user"
        ? "/home/test/.config/systemd/user"
        : "/etc/systemd/system";
  const sourcePath = `${directory}/${label}${platform === "darwin" ? ".plist" : ""}`;
  return { platform, label, sourcePath, detail: sourcePath, scope, legacy };
}

function setupLegacyMacService() {
  mockProcessPlatform("darwin");
  inventory([fileService("darwin", LEGACY_MAC_LABEL, "user", true)]);
}
async function scan(deep = false, runtime = makeDoctorIo(), prompts = makeDoctorPrompts()) {
  await maybeScanExtraGatewayServices({ deep }, runtime, prompts);
}
async function useRealCleanupHints() {
  const actual =
    await vi.importActual<typeof import("../daemon/inspect.js")>("../daemon/inspect.js");
  mocks.renderGatewayServiceCleanupHints.mockImplementation(
    actual.renderGatewayServiceCleanupHints,
  );
}
function mockPlistFs() {
  return {
    mkdir: vi.spyOn(fs, "mkdir").mockResolvedValue(undefined),
    access: vi.spyOn(fs, "access").mockResolvedValue(undefined),
    rename: vi.spyOn(fs, "rename").mockResolvedValue(undefined),
    unlink: vi.spyOn(fs, "unlink").mockResolvedValue(undefined),
  };
}
function expectNoInstall(runtime: ReturnType<typeof makeDoctorIo>) {
  expect(runtime.log).not.toHaveBeenCalledWith(
    expect.stringContaining("Installing OpenClaw gateway next."),
  );
}

function launchctlResult(params: Partial<LaunchctlResult> = {}): LaunchctlResult {
  return { stdout: "", stderr: "", code: 0, termination: "exit", ...params };
}

function expectBoundedLaunchctlCleanup() {
  const domain = typeof process.getuid === "function" ? `gui/${process.getuid()}` : "gui/501";
  expect(mocks.execLaunchctl.mock.calls.slice(0, 5)).toEqual([
    [["print", `${domain}/${LEGACY_MAC_LABEL}`], 5_000],
    [["print", `${domain}/${LEGACY_MAC_LABEL}`], 5_000],
    [["bootout", domain, LEGACY_MAC_PLIST], 5_000],
    [["unload", LEGACY_MAC_PLIST], 5_000],
    [["print", `${domain}/${LEGACY_MAC_LABEL}`], expect.any(Number)],
  ]);
  const probeTimeout = mocks.execLaunchctl.mock.calls[4]?.[1];
  expect(probeTimeout).toBeGreaterThan(0);
  expect(probeTimeout).toBeLessThanOrEqual(5_000);
}

beforeEach(() => {
  pinSnapshotMock.mockReset().mockReturnValue({ revision: "empty", stored: false });
  vi.clearAllMocks();
  mocks.writeConfig.mockReset().mockImplementation(async (nextConfig) => nextConfig);
  mocks.isContainerEnvironment.mockReturnValue(false);
  mocks.findExtraGatewayServices.mockResolvedValue({ services: [], errors: [] });
  mocks.renderGatewayServiceCleanupHints.mockReturnValue([]);
  mocks.isSystemdUnitActive.mockResolvedValue(ok(false));
  mocks.execLaunchctl.mockReset().mockResolvedValue(absent);
});

afterEach(() => {
  vi.restoreAllMocks();
  mockProcessPlatform(originalPlatform);
});

it.each([
  ["inactive", ok(false), "user", false],
  ["active", ok(true), "system", true],
  ["unknown", err("Failed to connect to bus: Permission denied"), "system", true],
] satisfies [string, Result<boolean, string>, "user" | "system", boolean][])(
  "reports non-legacy Linux services with %s activity",
  async (_, active, scope, reported) => {
    mockProcessPlatform("linux");
    await useRealCleanupHints();
    const service = fileService("linux", "custom-gateway.service", scope);
    inventory(
      [service],
      [
        {
          source: "/etc/systemd/system/openclaw-unreadable.service",
          message: "Service path could not be inspected.",
        },
      ],
    );
    mocks.isSystemdUnitActive.mockResolvedValue(active);
    await scan();
    expect(mocks.isSystemdUnitActive).toHaveBeenCalledWith(
      process.env,
      "custom-gateway.service",
      scope,
    );
    expectNoteContaining("openclaw-unreadable.service", "Gateway service inspection incomplete");
    if (reported) {
      expectNoteContaining("custom-gateway.service", "Other gateway-like services detected");
      expect(mocks.renderGatewayServiceCleanupHints).toHaveBeenCalledWith([service]);
      for (const command of ["status", "cat"]) {
        expectNoteContaining(
          `systemctl --${scope} ${command} -- custom-gateway.service`,
          "Inspection hints",
        );
      }
      expectNoNoteContaining(`rm ${service.sourcePath}`, "Cleanup hints");
    } else {
      expectNoNoteContaining("custom-gateway.service", "Other gateway-like services detected");
    }
    expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
  },
);

it("keeps Windows Node diagnostics with inspection advice", async () => {
  mockProcessPlatform("win32");
  await useRealCleanupHints();
  inventory([
    {
      platform: "win32",
      label: "\\OpenClaw Node",
      detail: "task: \\OpenClaw Node, run: C:\\OpenClaw\\openclaw.exe node run",
      scope: "system",
      legacy: false,
    },
  ]);
  await scan(true);
  expectNoteContaining("\\OpenClaw Node", "Other gateway-like services detected");
  expectNoteContaining('schtasks /Query /TN "\\OpenClaw Node" /V /FO LIST', "Inspection hints");
  expectNoNoteContaining("/Delete", "Cleanup hints");
  expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
  expect(mocks.execLaunchctl).not.toHaveBeenCalled();
});

it.each([false, true])("limits macOS cleanup hints to non-legacy extras (%s)", async (legacy) => {
  mockProcessPlatform("darwin");
  const extraService = fileService("darwin", "com.example.openclaw-gateway", "user", legacy);
  inventory([extraService]);
  mocks.renderGatewayServiceCleanupHints.mockReturnValue(
    legacy
      ? []
      : [
          "launchctl bootout gui/$UID/com.example.openclaw-gateway",
          "rm /Users/test/Library/LaunchAgents/com.example.openclaw-gateway.plist",
        ],
  );
  await scan(false, undefined, {
    ...makeDoctorPrompts(),
    confirmRuntimeRepair: vi.fn().mockResolvedValue(false),
  });
  expect(mocks.renderGatewayServiceCleanupHints).toHaveBeenCalledWith(legacy ? [] : [extraService]);
  if (!legacy) {
    expectNoteContaining("com.example.openclaw-gateway", "Cleanup hints");
  }
  expectNoNoteContaining("ai.openclaw.gateway", "Cleanup hints");
});

it("reports incomplete inspection without offering unverified cleanup", async () => {
  mockProcessPlatform("darwin");
  const source = "/Users/test/Library/LaunchAgents/ai.openclaw.backup.plist";
  inventory([], [{ source, message: "Service plist could not be inspected." }]);
  const prompts = makeDoctorPrompts();
  await scan(true, undefined, prompts);
  expect(mocks.findExtraGatewayServices).toHaveBeenCalledWith(process.env, { deep: true });
  expectNoteContaining(source, "Gateway service inspection incomplete");
  expectNoteContaining("could not be inspected", "Gateway service inspection incomplete");
  expect(mocks.renderGatewayServiceCleanupHints).not.toHaveBeenCalled();
  expect(prompts.confirmRuntimeRepair).not.toHaveBeenCalled();
  expect(mocks.execLaunchctl).not.toHaveBeenCalled();
  expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
});

it("skips host-service discovery in containers without an OpenClaw service", async () => {
  mocks.isContainerEnvironment.mockReturnValue(true);
  await expect(detectExtraGatewayServiceIssues({ deep: true })).resolves.toEqual({
    services: [],
    errors: [],
  });
  expect(mocks.findExtraGatewayServices).not.toHaveBeenCalled();
  expect(mocks.isSystemdUnitActive).not.toHaveBeenCalled();
});

it("preserves legacy services in externally managed repair without an environment override", async () => {
  mockProcessPlatform("linux");
  inventory([fileService("linux", "clawdbot-gateway.service", "user", true)]);
  const options = { repair: true, nonInteractive: true, externallyManaged: true };
  const runtime = makeDoctorIo();
  await withEnvAsync({ OPENCLAW_SERVICE_REPAIR_POLICY: undefined }, () =>
    maybeScanExtraGatewayServices(options, runtime, createDoctorPrompter({ runtime, options })),
  );
  expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
  expect(mocks.execLaunchctl).not.toHaveBeenCalled();
});

it("names only removable LaunchAgents and defaults to keeping them", async () => {
  mockProcessPlatform("darwin");
  inventory([
    fileService("darwin", LEGACY_MAC_LABEL, "user", true),
    fileService("darwin", "com.clawdbot.system", "system", true),
    { ...fileService("darwin", "missing", "user", true), sourcePath: undefined },
    fileService("darwin", "com.clawdbot.work", "user", true),
  ]);
  const prompts = makeDoctorPrompts();
  prompts.confirmRuntimeRepair.mockResolvedValue(false);
  await scan(false, undefined, prompts);
  expect(prompts.confirmRuntimeRepair).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      message: "Stop and remove com.clawdbot.gateway and com.clawdbot.work?",
      initialValue: false,
    }),
  );
  expect(mocks.execLaunchctl.mock.calls.map(([args]) => args[0])).toEqual(["print", "print"]);
});

it.each([false, true])(
  "removes only an orphaned backup (unit restored during confirmation: %s)",
  async (restored) => {
    mockProcessPlatform("linux");
    const unit = fileService("linux", "clawdbot-gateway.service", "user", true);
    await withTempDir("legacy-backup-", async (dir) => {
      const sourcePath = path.join(dir, `${unit.label}.bak`).replaceAll("\\", "/");
      await fs.writeFile(sourcePath, "[Service]\n", { mode: 0o600 });
      inventory([{ ...unit, sourcePath }]);
      const unlink = vi.spyOn(fs, "unlink");
      const prompts = makeDoctorPrompts();
      if (restored) {
        prompts.confirmRuntimeRepair.mockImplementationOnce(async () => {
          inventory([unit]);
          return true;
        });
      }
      await scan(false, undefined, prompts);
      expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
      if (restored) {
        expect(unlink).not.toHaveBeenCalled();
        expect(await fs.readFile(sourcePath, "utf8")).toBe("[Service]\n");
      } else {
        expect(unlink).toHaveBeenCalledExactlyOnceWith(sourcePath);
        await expect(fs.stat(sourcePath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(prompts.confirmRuntimeRepair).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Remove the backup file clawdbot-gateway.service.bak?",
        }),
      );
    });
  },
);

const linuxCleanupCases = [
  "recognized",
  "mapping-changed",
  "help",
  "unsupported",
  "external",
  "shadowed",
  "changed",
  "reloaded",
  "parent",
  "direct",
  "wrong-listener",
  "offline",
  "manager-appeared",
  "offline-backup-changed",
  "worker",
  "offline-worker",
  "offline-override",
  "offline-incomplete",
  "unverified",
  "unreadable",
  "backup-error",
];
it.each(linuxCleanupCases)(
  "limits %s legacy Linux cleanup to the verified service without touching other units",
  async (kind) => {
    mockProcessPlatform("linux");
    const label =
      kind === "unsupported" ? "clawdbot-gateway-custom.service" : "clawdbot-gateway.service";
    const mixed = kind === "recognized" || kind === "mapping-changed";
    const service = fileService("linux", label, "user", !mixed);
    inventory([{ ...service, marker: mixed ? "openclaw" : "clawdbot" }]);
    const available = vi
      .spyOn(await import("../daemon/systemd-exec.js"), "isSystemctlAvailable")
      .mockResolvedValue(!kind.startsWith("offline"));
    if (kind === "manager-appeared") {
      available.mockResolvedValueOnce(false);
    }
    vi.spyOn(await import("../infra/path-existence.js"), "realpathOrResolve").mockImplementation(
      async (file) => file,
    );
    vi.spyOn(await import("../infra/package-json.js"), "readPackageName").mockResolvedValue(
      kind.endsWith("worker") || kind === "unverified" ? null : "clawdbot",
    );
    const read = vi.spyOn(
      await import("../daemon/systemd-service-files.js"),
      "readSystemdServiceExecStart",
    );
    const command = {
      programArguments: [
        "/usr/bin/node",
        kind.endsWith("worker")
          ? "/srv/clawdbot-tools/dist/entry.js"
          : `/opt/${mixed ? "openclaw/lib/node_modules/" : ""}clawdbot/dist/entry.js`,
        "gateway",
        "--port",
        "18789",
      ],
      environment: {
        CLAWDBOT_SERVICE_MARKER: "clawdbot",
        CLAWDBOT_SERVICE_KIND: "gateway",
        CLAWDBOT_SYSTEMD_UNIT: label,
        CLAWDBOT_GATEWAY_PORT: "18789",
      },
      sourcePath: service.sourcePath,
    };
    if (kind === "help") {
      command.programArguments = ["/bin/sh", "-c", "/opt/clawdbot/clawdbot.mjs --help gateway"];
    }
    read.mockResolvedValue(command);
    if (kind === "offline-incomplete") {
      read.mockImplementation(async (_, options) => {
        options?.onCommandInspection?.({
          kind: "unavailable",
          error: new Error("multiple start commands"),
        });
        return { ...command, managedDefinition: command };
      });
    }
    if (kind === "offline-override") {
      read.mockResolvedValue({
        ...command,
        definitionPaths: [service.detail, `${service.detail}.d/override.conf`],
        managedDefinition: command,
        managedOverrides: { launcher: "command" },
        programArguments: ["/usr/bin/sleep", "infinity"],
      });
    }
    if (kind === "unreadable") {
      read.mockRejectedValue(Object.assign(new Error("access denied"), { code: "EACCES" }));
    }
    if (kind === "backup-error") {
      vi.spyOn(fs, "access").mockRejectedValue(Object.assign(new Error("I/O"), { code: "EIO" }));
    }
    const titled = ["parent", "direct", "wrong-listener"].includes(kind);
    if (titled) {
      vi.spyOn(
        await import("../infra/gateway-lock-process.js"),
        "readGatewayLockProcessCmdline",
      ).mockReturnValue([kind === "parent" ? "clawdbot" : "clawdbot-gateway"]);
      vi.spyOn(await import("../infra/ports-inspect.js"), "inspectPortUsage").mockResolvedValue({
        status: "busy",
        port: 18789,
        hints: [],
        listeners: [
          kind === "parent"
            ? { pid: process.pid + 1, ppid: process.pid }
            : { pid: kind === "direct" ? process.pid : process.pid + 1 },
        ],
      });
    }
    if (kind === "offline" || kind === "offline-backup-changed") {
      const access = vi.spyOn(fs, "access").mockResolvedValue(undefined);
      if (kind === "offline-backup-changed") {
        access.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
      }
    }
    const unlink = vi.spyOn(fs, "unlink").mockResolvedValue(undefined);
    vi.spyOn(
      await import("../daemon/systemd-runtime.js"),
      "readSystemdServiceRuntime",
    ).mockResolvedValue(
      kind === "reloaded" || titled
        ? { status: "running", pid: process.pid }
        : { status: "stopped" },
    );
    if (kind === "shadowed" || kind === "changed") {
      if (kind === "changed") {
        read.mockResolvedValueOnce(command);
      }
      read.mockResolvedValue({ ...command, sourcePath: `/other/${label}` });
    }
    const runtime = makeDoctorIo();
    const prompts = makeDoctorPrompts();
    if (kind === "mapping-changed") {
      prompts.confirmRuntimeRepair.mockImplementationOnce(async () => {
        expect(read).toHaveBeenCalledTimes(1);
        read.mockImplementation(async (_, opts) => (opts?.requireHostLauncher ? null : command));
        return true;
      });
    }
    await withEnvAsync(
      { OPENCLAW_SERVICE_REPAIR_POLICY: kind === "external" ? "external" : undefined },
      () => scan(false, runtime, prompts),
    );
    expectNoteContaining(label, "Other gateway-like services detected");
    if (kind === "offline" || kind === "manager-appeared" || kind === "offline-backup-changed") {
      expect(prompts.confirmRuntimeRepair).toHaveBeenCalledWith(
        expect.objectContaining({
          initialValue: false,
          message:
            kind === "offline"
              ? "The service may keep running. Remove the service file clawdbot-gateway.service and the backup file clawdbot-gateway.service.bak?"
              : "The service may keep running. Remove the service file clawdbot-gateway.service?",
        }),
      );
      expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
      expect(unlink.mock.calls.map(([file]) => file)).toEqual(
        kind === "offline" ? [service.sourcePath, `${service.sourcePath}.bak`] : [],
      );
    } else if (kind === "recognized" || kind === "parent" || kind === "direct") {
      expect(mocks.uninstallUserSystemdGatewayUnit).toHaveBeenCalledExactlyOnceWith({
        target: { scope: "user", unitName: label, unitPath: service.sourcePath },
        env: expect.objectContaining({ OPENCLAW_SYSTEMD_UNIT: label }),
        stdout: process.stdout,
      });
      expectNoteContaining(label, "Legacy gateway removed");
    } else {
      expect(prompts.confirmRuntimeRepair).toHaveBeenCalledTimes(kind.endsWith("changed") ? 1 : 0);
      expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
      expect(mocks.note.mock.calls.some(([, title]) => title === "Legacy gateway removed")).toBe(
        false,
      );
      if (kind === "external") {
        expect(mocks.note).toHaveBeenCalledWith(
          formatServiceRepairDeferredNote("external"),
          "Legacy gateway cleanup skipped",
        );
      } else if (kind !== "unsupported") {
        expectNoteContaining(
          `left it unchanged. Check the service file listed above. If systemctl is available, run systemctl --user status -- ${label}`,
          "Legacy gateway cleanup skipped",
        );
      } else {
        expectNoteContaining(
          `${label} (legacy unit name not recognized)`,
          "Legacy gateway cleanup skipped",
        );
      }
    }
    expectNoInstall(runtime);
  },
);

const absent = launchctlResult({ code: 113, stderr: "Could not find service" });

it.each(["replacement", "foreign", "changed", "unreadable"])(
  "leaves a %s LaunchAgent alone",
  async (kind) => {
    setupLegacyMacService();
    const domain = typeof process.getuid === "function" ? `gui/${process.getuid()}` : "gui/501";
    const source = kind === "foreign" ? "/other/job.plist" : LEGACY_MAC_PLIST;
    const entry =
      kind === "foreign" ? "/opt/node_modules/clawdbot/dist/entry.js" : "/opt/worker.js";
    const replacement = launchctlResult({
      stdout: `${domain}/${LEGACY_MAC_LABEL} = {\n\tpath = ${source}\n\tprogram = /usr/bin/node\n\targuments = {\n\t\t/usr/bin/node\n\t\t${entry}\n\t\tgateway\n\t}\n}\n`,
    });
    if (kind === "changed") {
      mocks.execLaunchctl.mockResolvedValueOnce(absent);
    }
    mocks.execLaunchctl.mockResolvedValueOnce(
      kind === "unreadable" ? launchctlResult({ code: 1 }) : replacement,
    );
    const { rename, unlink } = mockPlistFs();
    const prompts = makeDoctorPrompts();
    await scan(false, undefined, prompts);
    expect(prompts.confirmRuntimeRepair).toHaveBeenCalledTimes(kind === "changed" ? 1 : 0);
    expect(mocks.execLaunchctl.mock.calls.map(([args]) => args[0])).toEqual(
      kind === "changed" ? ["print", "print"] : ["print"],
    );
    expect(rename).not.toHaveBeenCalled();
    expect(unlink).not.toHaveBeenCalled();
  },
);

const stopped = launchctlResult({ stdout: "state = waiting\npid = 0\n" });
const timeout = launchctlResult({ code: 124, termination: "timeout" });
const denied = launchctlResult({ code: 1, stderr: "Permission denied" });
const sequence = (...probes: LaunchctlResult[]) => [
  launchctlResult(),
  launchctlResult(),
  ...probes,
];
const reasons = {
  inspect: "could not inspect plist",
  move: "could not move plist",
  unload: "launchctl could not confirm unload",
};
it.each<[string, LaunchctlResult[], ("absent" | "trash-denied" | keyof typeof reasons)?]>([
  ["missing service", sequence(absent)],
  ["missing process", sequence(launchctlResult({ code: 113, stderr: "No such process" }))],
  ["registered stopped label", sequence(stopped, absent)],
  ["absent plist", sequence(absent), "absent"],
  ["uninspectable plist", sequence(absent), "inspect"],
  ["unmovable plist", sequence(absent), "move"],
  ["Trash-denied plist", sequence(absent), "trash-denied"],
  ["timeouts", [timeout, timeout, timeout], "unload"],
  ["unknown failures", [denied, denied, denied], "unload"],
  ["loaded probe after successful unload", [timeout, launchctlResult(), stopped, denied], "unload"],
])("settles legacy macOS cleanup for %s", async (_, outcomes, failure) => {
  setupLegacyMacService();
  for (const result of [absent, absent, ...outcomes]) {
    mocks.execLaunchctl.mockResolvedValueOnce(result);
  }
  const { mkdir, access, rename, unlink } = mockPlistFs();
  if (failure === "absent" || failure === "inspect") {
    const code = failure === "absent" ? "ENOENT" : "EACCES";
    access.mockRejectedValue(Object.assign(new Error(code), { code }));
  }
  if (failure === "move") {
    rename.mockRejectedValue(new Error("permission denied"));
  }
  if (failure === "trash-denied") {
    rename.mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
  }
  const runtime = makeDoctorIo();
  await scan(false, runtime);
  expectBoundedLaunchctlCleanup();
  expect(mocks.execLaunchctl).toHaveBeenCalledTimes(outcomes.length + 2);
  if (failure === "unload") {
    for (const operation of [mkdir, access, rename]) {
      expect(operation).not.toHaveBeenCalled();
    }
    expect(runtime.log).not.toHaveBeenCalledWith(
      "Legacy gateway services removed. Installing OpenClaw gateway next.",
    );
  } else {
    expect(rename).toHaveBeenCalledTimes(failure === "absent" || failure === "inspect" ? 0 : 1);
    expect(unlink).toHaveBeenCalledTimes(failure === "trash-denied" ? 1 : 0);
    expectNoInstall(runtime);
  }
  if (failure && failure !== "absent" && failure !== "trash-denied") {
    expectNoteContaining(
      `${LEGACY_MAC_LABEL} (${reasons[failure]})`,
      "Legacy gateway cleanup skipped",
    );
    expectNoNoteContaining(LEGACY_MAC_LABEL, "Legacy gateway removed");
  } else {
    expectNoteContaining(LEGACY_MAC_LABEL, "Legacy gateway removed");
    expectNoNoteContaining(LEGACY_MAC_LABEL, "Legacy gateway cleanup skipped");
    if (failure === "trash-denied") {
      expectNoNoteContaining(".Trash", "Legacy gateway removed");
    }
  }
});

it.skipIf(process.platform === "win32").each([false, true])(
  "uses real command outcomes for legacy cleanup (signal=%s)",
  async (signal) => {
    setupLegacyMacService();
    const actual = await vi.importActual<typeof import("../daemon/launchd-exec.js")>(
      "../daemon/launchd-exec.js",
    );
    mocks.execLaunchctl.mockImplementation(actual.execLaunchctl);
    await withTempDir("openclaw-doctor-launchctl-", async (dir) => {
      await fs.writeFile(
        path.join(dir, "launchctl"),
        `#!/bin/sh\nif [ "$1" = print ]; then\n  printf 'Could not find service\\n' >&2\n  ${signal ? "kill -TERM $$" : "exit 113"}\nfi\nexit 0\n`,
        { mode: 0o700 },
      );
      const { rename } = mockPlistFs();
      await withEnvAsync({ PATH: dir }, async () => {
        await scan();
      });
      expect(rename).toHaveBeenCalledTimes(signal ? 0 : 1);
      expectNoteContaining(
        LEGACY_MAC_LABEL,
        signal ? "Legacy gateway cleanup skipped" : "Legacy gateway removed",
      );
    });
  },
);
