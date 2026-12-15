import "./update-command-service-maintenance.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as serviceFiles from "../../daemon/inspect-files.js";
import * as gatewayBindings from "../../daemon/managed-gateway-bindings.js";
import type {
  GatewayServiceState,
  SystemdGatewayInstallation,
} from "../../daemon/service-types.js";
import * as gatewayService from "../../daemon/service.js";
import { createMockGatewayService } from "../../daemon/service.test-helpers.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { createUpdateFailureFact } from "../../infra/update-failure-facts.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";
import {
  isUpdateRunTerminalNoticeText,
  renderUpdateRunSummary,
} from "../../infra/update-run-notice.js";
import { summarizeUpdateStepFailure } from "../../infra/update-run-record.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import * as nativeExec from "../../process/exec.js";
import { defaultRuntime } from "../../runtime.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { findLiveSiblingManagedGatewayForSlot } from "../../update/serving-release.js";
import { updateResult } from "./update-command-maintenance-fixtures.test-support.js";
import { withUpdateInProgressEnv } from "./update-command-service-env.js";
import {
  gatewayCommand,
  maintenanceDefaults,
} from "./update-command-service-fixtures.test-support.js";
import {
  maybeStopManagedServiceBeforeMutableUpdate,
  revalidateManagedGatewayServiceAfterUpdate,
  type PreManagedServiceStop,
} from "./update-command-service-maintenance.js";
import { assertManagedGatewayArtifactPublication } from "./update-command-service-revalidation.js";
import { maybeRestartService } from "./update-command-service.js";

const { withServiceHome, fixtureGatewayPid, mockMaintenanceService, mocks, expectNoServiceCalls } =
  await import("./update-command-service-maintenance.test-support.js");

describe("native manager identity", () => {
  beforeEach(() => mockProcessPlatform("linux"));

  const params = { ...maintenanceDefaults, phase: "inspect" as const };
  const ownedIdentity = { serviceManagerUid: 2001, serviceUpdateVerdict: { kind: "owned" } };
  const inspect = () => maybeStopManagedServiceBeforeMutableUpdate(params);
  const prepare = (expectedService: PreManagedServiceStop) =>
    maybeStopManagedServiceBeforeMutableUpdate({ ...params, phase: "prepare", expectedService });

  async function withEffectiveUid<T>(uid: number, run: () => Promise<T>): Promise<T> {
    const existingGeteuid = Object.getOwnPropertyDescriptor(process, "geteuid");
    Object.defineProperty(process, "geteuid", { configurable: true, value: () => uid });
    try {
      return await run();
    } finally {
      if (existingGeteuid) {
        Object.defineProperty(process, "geteuid", existingGeteuid);
      } else {
        Reflect.deleteProperty(process, "geteuid");
      }
    }
  }

  function mockService(
    home: string,
    managerUid: () => number | undefined,
    seenRoutes?: Array<string | undefined>,
  ) {
    return mockMaintenanceService(home, {
      readCommand: async (env) => {
        seenRoutes?.push(env.DBUS_SESSION_BUS_ADDRESS);
        return gatewayCommand(home);
      },
      readRuntime: async () => ({
        status: "running",
        pid: fixtureGatewayPid,
        systemd: { managerUid: managerUid() },
      }),
    });
  }

  it.each([
    { label: "changed account", uid: 3002 },
    { label: "missing account", uid: undefined },
    { label: "retained manager route", uid: 2001 },
  ])("revalidates native manager identity before preparation: $label", (scenario) =>
    withServiceHome(async (home) => {
      let managerUid: number | undefined = 2001;
      const seenRoutes: Array<string | undefined> = [];
      const { stop } = mockService(home, () => managerUid, seenRoutes);
      const before = await inspect();
      expect(before).toMatchObject(ownedIdentity);
      managerUid = scenario.uid;
      const admittedRoute = "unix:path=/run/user/2001/bus";
      before.serviceEnv = { ...before.serviceEnv, DBUS_SESSION_BUS_ADDRESS: admittedRoute };
      const readsBeforePreparation = seenRoutes.length;
      if (managerUid === 2001) {
        await expect(prepare(before)).resolves.toMatchObject({ stopped: true, ...ownedIdentity });
        expect(stop).toHaveBeenCalledOnce();
        expect(new Set(seenRoutes.slice(readsBeforePreparation))).toEqual(new Set([admittedRoute]));
      } else {
        await expect(prepare(before)).rejects.toThrow(/ownership|manager identity/);
        expect(stop).not.toHaveBeenCalled();
      }
    }),
  );

  it("names both installations when the admitted Gateway command moves to another install", () =>
    withServiceHome(async (home) => {
      const otherRoot = path.join(home, "other-openclaw");
      await fs.mkdir(otherRoot);
      await fs.writeFile(path.join(otherRoot, "package.json"), '{"name":"openclaw"}');
      await fs.writeFile(path.join(otherRoot, "openclaw.mjs"), "");
      const service = mockService(home, () => 2001);
      const before = await inspect();
      expect(before.serviceUpdateVerdict?.kind).toBe("owned");
      service.readCommand = async () => gatewayCommand(home, otherRoot);
      const failure = await prepare(before).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      for (const message of [
        `Update install root: ${process.cwd()}`,
        `Gateway install root: ${otherRoot}`,
        `Update binary: ${path.join(process.cwd(), "openclaw.mjs")}`,
        "Different installations: align PATH",
        "openclaw gateway status --deep",
      ]) {
        expect(failure).toMatchObject({ message: expect.stringContaining(message) });
      }
      expect(service.stop).not.toHaveBeenCalled();
    }));

  it("loads a collected systemd unit from a shipped stopped handoff", () =>
    withServiceHome(async (home) =>
      withEffectiveUid(2001, async () => {
        let collected = false;
        const loadUids: Array<number | undefined> = [];
        const service = mockService(home, () => 2001);
        service.readCommand = async (_env, options) => {
          if (collected) {
            loadUids.push(options?.loadForInspection?.managerUid);
          }
          return gatewayCommand(home);
        };
        service.readRuntime = async (_env, options) => {
          if (collected) {
            loadUids.push(options?.loadForInspection?.managerUid);
          }
          return {
            status: collected ? "stopped" : "running",
            ...(collected ? {} : { pid: fixtureGatewayPid }),
            systemd: { managerUid: 2001 },
          };
        };
        const before = await inspect();
        expect(before).toMatchObject({ stopped: false, ...ownedIdentity });
        Object.assign(before, {
          stopped: true,
          stoppedAtMs: Date.now(),
          serviceManagerUid: undefined,
        });
        collected = true;
        await expect(
          maybeStopManagedServiceBeforeMutableUpdate({
            ...params,
            expectedService: before,
            assertCurrent: () => {},
          }),
        ).resolves.toMatchObject({ stopped: false, ...ownedIdentity });
        expect(loadUids).not.toHaveLength(0);
        expect(new Set(loadUids)).toEqual(new Set([2001]));
      }),
    ));
});

it.each([
  { account: "user", uid: 2001, update: true },
  { account: "root", uid: 0, update: true },
  { account: "standalone Doctor", uid: 0, update: false },
  { account: "unprivileged Doctor", uid: 2001, update: false },
  { account: "dueling", uid: 2001, update: true },
])("preserves system-service ownership for $account (update=$update)", ({ account, uid, update }) =>
  withServiceHome(async (home) => {
    mockProcessPlatform("linux");
    vi.spyOn(process, "getuid").mockReturnValue(uid);
    vi.spyOn(process, "geteuid").mockReturnValue(uid);
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
    const root = await fs.realpath(process.cwd());
    const unitName = update ? "openclaw-production@worker.service" : "openclaw.service";
    const restartCommand = `sudo systemctl restart ${unitName}`;
    const service = createMockGatewayService();
    mocks.service.mockReturnValue(service);
    const system = {
      scope: "system" as const,
      unitName,
      unitPath: "/etc/systemd/system/" + unitName,
    };
    const systemdInstallation: SystemdGatewayInstallation =
      account === "dueling"
        ? {
            kind: "dueling",
            system,
            user: {
              scope: "user",
              unitName,
              unitPath: path.join(home, ".config/systemd/user", unitName),
            },
          }
        : { kind: "system", system };
    vi.spyOn(gatewayService, "readGatewayServiceState").mockResolvedValue({
      installed: true,
      loadState: { status: "loaded" },
      running: true,
      env: { HOME: home },
      command: gatewayCommand(home, root),
      runtime: { status: "running", pid: fixtureGatewayPid, systemd: { managerUid: 0 } },
      systemdInstallation,
    });
    const prepare = () =>
      maybeStopManagedServiceBeforeMutableUpdate({
        ...maintenanceDefaults,
        root,
        phase: "prepare",
      });
    const prepared = await (update ? withUpdateInProgressEnv(undefined, prepare) : prepare());
    if (!update && uid === 0) {
      expect(prepared).toMatchObject({ stopped: true });
      expect(service.stop).toHaveBeenCalledOnce();
      return;
    }
    expectNoServiceCalls(service.stop, service.start, service.restart, service.install);
    expect(mocks.prepareStop).not.toHaveBeenCalled();
    expect(mocks.drain).not.toHaveBeenCalled();
    if (!update) {
      expect(prepared).toMatchObject({
        stopped: false,
        blockMessage: expect.stringContaining(`sudo systemctl stop ${unitName}`),
        blockFailureFacts: [expect.objectContaining({ check: "gateway-stop" })],
      });
      expect(
        prepared.blockFailureFacts?.map((fact) => createUpdateFailureFact(fact).message).join("\n"),
      ).toContain(`sudo systemctl stop ${unitName}`);
      return;
    }
    expect(prepared).toMatchObject({
      stopped: false,
      running: true,
      serviceMutationAllowed: false,
      serviceMutationSkipMessage: expect.stringContaining(restartCommand),
    });
    const result = updateResult({ root, durationMs: 0 });
    await expect(
      maybeRestartService({
        shouldRestart: false,
        refreshServiceEnv: false,
        serviceEnv: prepared.serviceEnv,
        serviceMutationSkipMessage: prepared.serviceMutationSkipMessage,
        result,
        opts: { json: true },
        gatewayPort: 18789,
        timeoutMs: 1000,
      }),
    ).resolves.toBe("ok");
    expect(defaultRuntime.error).toHaveBeenCalledWith(prepared.serviceMutationSkipMessage);
    expect(result.steps).toMatchObject([
      {
        exitCode: 0,
        advisory: {
          kind: "recoverable-maintenance",
          message: expect.stringContaining(restartCommand),
        },
      },
    ]);
    expectNoServiceCalls(service.stop, service.start, service.restart, service.install);
    expect(mocks.prepareStop).not.toHaveBeenCalled();
    expect(mocks.drain).not.toHaveBeenCalled();
  }),
);

describe("service fingerprint", () => {
  const root = process.cwd();
  type Publication = Parameters<typeof assertManagedGatewayArtifactPublication>[0];
  type Command = NonNullable<GatewayServiceState["command"]>;

  function publish(env: NodeJS.ProcessEnv, options: Partial<Publication> = {}) {
    return assertManagedGatewayArtifactPublication({
      roots: [root],
      env,
      timeoutMs: 30_000,
      assertCurrent: () => {},
      updateInstallKind: "package",
      shouldRestart: true,
      ...options,
    });
  }

  function selected(
    command: Command,
    refreshDefinition = true,
    overrides: Partial<PreManagedServiceStop> = {},
  ): PreManagedServiceStop {
    return {
      inspected: true,
      runtimeInspected: true,
      running: true,
      stopped: false,
      serviceEnv: command.environment,
      serviceUpdateVerdict: {
        kind: "owned",
        root,
        fingerprint: sha256Hex(stableStringify(command)),
        refreshDefinition,
      },
      ...overrides,
    };
  }

  it.each(["command", "state", "loaded launchd label"])(
    "keeps the blocking Gateway's %s and recovery action through failure normalization",
    (profileSource) =>
      withServiceHome(async (home) => {
        const launchd = profileSource === "loaded launchd label";
        mockProcessPlatform(launchd ? "darwin" : "linux");
        const unit = "custom-sibling.service";
        const env = {
          HOME: home,
          OPENCLAW_SYSTEMD_UNIT: unit,
          OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.discovered",
        };
        const service = mockMaintenanceService(home);
        vi.spyOn(gatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([{ env }]);
        const state: GatewayServiceState = {
          installed: true,
          loadState: { status: "loaded" },
          running: true,
          env: { ...env, OPENCLAW_PROFILE: profileSource === "state" ? "rescue" : undefined },
          command: {
            ...gatewayCommand(home),
            environment: {
              HOME: home,
              ...(profileSource === "command" ? { OPENCLAW_PROFILE: "rescue" } : {}),
            },
          },
          runtime: { status: "running", pid: fixtureGatewayPid, systemd: { unit } },
        };
        const target = "gui/501/ai.openclaw.loaded";
        const sourcePath = path.join(home, "retained.plist");
        if (launchd) {
          vi.spyOn(gatewayBindings, "readManagedGatewayBindingState").mockResolvedValue({
            ...state,
            launchAgent: {
              target,
              sourcePath,
              program: "/usr/local/bin/node",
              programArguments: gatewayCommand(home).programArguments,
              environment: {},
            },
          });
        } else {
          vi.spyOn(gatewayService, "readGatewayServiceState").mockResolvedValue(state);
        }
        const failure = await publish({ HOME: home, OPENCLAW_PROFILE: "selected" }).then(
          () => {
            throw new Error("Expected shared-install refusal");
          },
          (error: unknown) => {
            if (!(error instanceof UpdatePreMutationError)) {
              throw error;
            }
            return error;
          },
        );
        const step = {
          name: failure.reason,
          exitCode: 1,
          failureFacts: failure.failureFacts.map((fact) => createUpdateFailureFact(fact)),
        };
        const run = {
          status: "failed" as const,
          reason: failure.reason,
          origin: { nextAction: "Run `openclaw triage` to diagnose and repair the failed update." },
          steps: [
            {
              step: step.name,
              status: "failed" as const,
              exitCode: step.exitCode,
              detail: summarizeUpdateStepFailure(step),
              failureFacts: step.failureFacts,
            },
          ],
        };
        const summary = renderUpdateRunSummary(run);
        expect(failure.reason).toBe("runtime-artifact-publication");
        expect(summary).toContain(
          launchd ? 'Gateway "ai.openclaw.loaded" still uses' : 'Gateway "rescue" still uses',
        );
        expect(summary).toMatch(/Stop that Gateway.*retry the update.*start it/);
        for (const diagnostic of [
          root,
          unit,
          target,
          sourcePath,
          env.OPENCLAW_LAUNCHD_LABEL,
          "runtime-artifact-publication",
          "selected",
          "openclaw triage",
        ]) {
          expect(summary).not.toContain(diagnostic);
        }
        const manualCommand = "openclaw --profile selected update";
        expect(renderUpdateRunSummary(run, { manualCommand })).toContain(
          `run \`${manualCommand}\` in your terminal`,
        );
        expect(isUpdateRunTerminalNoticeText(summary)).toBe(true);
        expectNoServiceCalls(service.stop, service.start, service.restart, service.install);
      }),
  );

  it.each([
    ["win32", "publication", "equivalent selected wrapper", true],
    ["win32", "publication", "unlisted wrapper", false],
    ["win32", "publication", "Task still registered", false],
    ["win32", "publication", "changed command", false],
    ["linux", "before-stop", "no declared profile", true],
    ["linux", "publication", "declared selected", true],
    ["linux", "before-stop", "changed declared profile", false],
    ["linux", "publication", "other native unit", false],
  ] as const)("keeps selected %s correspondence at %s: %s", (platform, phase, scenario, accepted) =>
    withServiceHome(async (home) => {
      mockProcessPlatform(platform);
      const windows = platform === "win32";
      const startup = "C:\\Startup\\Gateway.vbs";
      const unit = "openclaw-gateway-selected.service";
      const observedUnit = scenario === "other native unit" ? "custom-sibling.service" : unit;
      const selectedEnv: Record<string, string> = { HOME: home, OPENCLAW_PROFILE: "selected" };
      if (!windows) {
        selectedEnv.OPENCLAW_SYSTEMD_UNIT = unit;
      }
      const environment: Record<string, string> = windows ? selectedEnv : { HOME: home };
      if (scenario !== "no declared profile") {
        environment.OPENCLAW_PROFILE = "selected";
      }
      const command = {
        ...gatewayCommand(home),
        environment,
        sourcePath: windows
          ? "C:\\Gateway\\gateway.cmd"
          : path.join(home, "shared-template.service"),
      };
      const observedCommand = windows
        ? {
            ...command,
            sourcePath: "c:/Gateway/gateway.cmd",
            definitionPaths: [startup, "c:/Gateway/gateway.cmd"],
            programArguments: [...command.programArguments],
          }
        : scenario === "changed declared profile"
          ? { ...command, environment: { ...environment, OPENCLAW_PROFILE: "changed" } }
          : command;
      if (scenario === "changed command") {
        observedCommand.programArguments.push("--verbose");
      }
      const selectedCommand: Command = { ...command };
      if (windows && scenario !== "Task still registered") {
        selectedCommand.startupEntryPaths = [
          scenario === "unlisted wrapper" ? "C:\\Startup\\Other.vbs" : startup,
        ];
      }
      const env = windows
        ? selectedEnv
        : {
            HOME: home,
            OPENCLAW_SYSTEMD_UNIT: observedUnit,
            OPENCLAW_PROFILE: observedCommand.environment.OPENCLAW_PROFILE,
          };
      const state: GatewayServiceState = {
        installed: !windows,
        loadState: { status: windows ? "not-loaded" : "loaded" },
        running: true,
        env,
        command: observedCommand,
        runtime: {
          status: "running",
          pid: process.pid,
          ...(windows ? {} : { systemd: { scope: "user", unit: observedUnit, managerUid: 501 } }),
        },
      };
      vi.spyOn(gatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([
        windows
          ? { env, scope: "user", windowsStartupEntry: startup }
          : {
              env: { HOME: home, OPENCLAW_SYSTEMD_UNIT: observedUnit },
              scope: "user",
              systemdReadTarget: {
                scope: "user",
                unitName: observedUnit,
                unitPath: command.sourcePath,
              },
            },
      ]);
      vi.spyOn(gatewayService, "readGatewayServiceState").mockImplementation(
        async (_service, args) => ({
          ...state,
          command: windows && !args?.windowsStartupEntry ? selectedCommand : observedCommand,
        }),
      );
      const admission = publish(selectedEnv, {
        phase,
        shouldRestart: !windows && phase === "before-stop",
        selected: selected(
          command,
          windows,
          windows
            ? {}
            : {
                serviceEnv: { ...environment, OPENCLAW_SYSTEMD_UNIT: unit },
                serviceManagerUid: 501,
              },
        ),
      });
      if (accepted) {
        await expect(admission).resolves.toBeUndefined();
      } else {
        await expect(admission).rejects.toMatchObject({ reason: "runtime-artifact-publication" });
      }
    }),
  );

  it.each([
    { scenario: "the selected Gateway", startupPid: 4242, accepted: true },
    { scenario: "another live Gateway", startupPid: 5151, accepted: false },
    { scenario: "a different profile", startupPid: 4242, profile: "other", accepted: false },
    {
      scenario: "the selected Gateway without a stop",
      startupPid: 4242,
      shouldRestart: false,
      accepted: false,
    },
  ])(
    "treats a leftover Startup entry observing $scenario before the Task stop",
    ({ startupPid, profile, shouldRestart = true, accepted }) =>
      withServiceHome(async (home) => {
        mockProcessPlatform("win32");
        const taskEnv = { HOME: home, OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway" };
        const startup =
          "C:\\Users\\dev\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\OpenClaw Gateway.cmd";
        const command: Command = {
          ...gatewayCommand(home),
          environment: taskEnv,
          sourcePath: "C:\\Users\\dev\\.openclaw\\gateway.cmd",
        };
        const live = (pid: number, observedProfile?: string): GatewayServiceState => ({
          installed: true,
          loadState: { status: "loaded" },
          running: true,
          env: observedProfile ? { ...taskEnv, OPENCLAW_PROFILE: observedProfile } : taskEnv,
          command,
          runtime: { status: "running", pid },
        });
        vi.spyOn(gatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([
          { env: taskEnv, scope: "system" },
          { env: { HOME: home }, scope: "user", windowsStartupEntry: startup },
        ]);
        vi.spyOn(gatewayService, "readGatewayServiceState").mockImplementation(
          async (_service, args) =>
            args?.windowsStartupEntry ? live(startupPid, profile) : live(4242),
        );
        const admission = publish(taskEnv, {
          phase: "before-stop",
          shouldRestart,
          selected: selected(command, false, { servicePid: 4242 }),
        });
        if (accepted) {
          await expect(admission).resolves.toBeUndefined();
        } else {
          await expect(admission).rejects.toMatchObject({
            reason: "runtime-artifact-publication",
            message: expect.stringContaining(
              `Gateway "${profile ?? "OpenClaw Gateway"}" still uses this installation`,
            ),
          });
        }
      }),
  );

  it.each([
    { scenario: "unjoined native read", prepared: false },
    { scenario: "authority revoked during read", prepared: false },
    { scenario: "unjoined native read", prepared: true },
  ])("preserves the update fence after $scenario (prepared=$prepared)", ({ scenario, prepared }) =>
    withServiceHome(async (home) => {
      mockProcessPlatform("linux");
      const env = { HOME: home };
      let revoked = false;
      const failure =
        scenario === "unjoined native read"
          ? new CommandProcessCleanupError()
          : new Error("Original update authority was revoked");
      vi.spyOn(gatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([{ env }]);
      vi.spyOn(gatewayService, "readGatewayServiceState").mockImplementation(async () => {
        await Promise.resolve();
        if (scenario === "unjoined native read") {
          throw failure;
        }
        revoked = true;
        throw new Error("Ordinary inspection unavailable");
      });
      await expect(
        prepared
          ? findLiveSiblingManagedGatewayForSlot({
              env,
              prefix: home,
              slot: path.join(home, "openclaw"),
              resolvedRoot: root,
            })
          : publish(env, {
              assertCurrent: () => {
                if (revoked) {
                  throw failure;
                }
              },
            }),
      ).rejects.toBe(failure);
    }),
  );

  it("retains uncertain native plist cleanup through publication inventory", () =>
    withServiceHome(async (home) => {
      mockProcessPlatform("darwin");
      const directory = path.join(home, "Library", "LaunchAgents");
      const pathname = path.join(directory, "ai.openclaw.sibling.plist");
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(pathname, "<plist><dict/></plist>");
      const collect = serviceFiles.collectServiceFiles;
      vi.spyOn(serviceFiles, "collectServiceFiles").mockImplementation((params) =>
        params.dir === directory ? collect(params) : Promise.resolve([]),
      );
      const failure = new CommandProcessCleanupError();
      vi.spyOn(nativeExec, "runExec").mockImplementation(async (bin) => {
        expect(bin).toBe("/usr/bin/plutil");
        throw failure;
      });
      await expect(publish({ HOME: home })).rejects.toBe(failure);
    }));

  it.each([
    "shipped handoff",
    "shipped startup handoff",
    "shipped startup protected handoff",
    "unavailable manager",
    "foreign executable",
    "unchanged protected command",
    "changed protected command",
    "changed protected environment",
    "changed protected working directory",
    "changed protected override",
  ])("revalidates the shipped managed-service stop record: %s", (scenario) =>
    withServiceHome(async (home) => {
      mockProcessPlatform(scenario.includes("startup") ? "win32" : "linux");
      const command = {
        ...gatewayCommand(home),
        ...(scenario.includes("startup") ? { sourcePath: path.join(home, "gateway.cmd") } : {}),
      };
      const protectedCommand = scenario.includes("protected");
      const fingerprint = sha256Hex(stableStringify(command));
      const before = selected(command, !protectedCommand, { stopped: true });
      const environment: Record<string, string> = { ...command.environment };
      const observed: Command = { ...command, environment };
      if (scenario.includes("startup")) {
        observed.startupEntryPaths = [path.join(home, "Gateway.vbs")];
      }
      if (protectedCommand) {
        observed.managedDefinition = command;
        observed.managedOverrides =
          scenario === "changed protected override" ? { launcher: "command" } : {};
      }
      if (scenario === "changed protected working directory") {
        observed.workingDirectory = home;
      }
      if (scenario === "foreign executable") {
        observed.programArguments = gatewayCommand(home, path.join(home, "other")).programArguments;
      }
      if (scenario === "changed protected command") {
        observed.programArguments = [...command.programArguments, "--verbose"];
      }
      if (scenario === "changed protected environment") {
        environment.FIXTURE_VALUE = "changed";
      }
      const service = createMockGatewayService({
        readCommand: async () => observed,
        readRuntime: async () => ({
          status: "stopped",
          systemd: { managerUid: scenario === "unavailable manager" ? undefined : 2001 },
        }),
        isLoaded: async () => true,
      });
      const state = await gatewayService.readGatewayServiceState(service, {
        env: before.serviceEnv,
        requireEffective: true,
        requireLoadedCommand: true,
      });
      const revalidated = revalidateManagedGatewayServiceAfterUpdate({
        state,
        root,
        preManagedServiceStop: before,
      });
      if (scenario.startsWith("shipped") || scenario === "unchanged protected command") {
        await expect(revalidated).resolves.toMatchObject({
          kind: "owned",
          fingerprint,
          refreshDefinition: !protectedCommand,
        });
      } else {
        await expect(revalidated).rejects.toThrow(
          scenario === "unavailable manager"
            ? /inspection is unavailable/
            : /ownership or manager identity changed/,
        );
      }
    }),
  );
});
