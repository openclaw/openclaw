import "../cli/update-cli/update-command-service-maintenance.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as serviceMaintenance from "../cli/update-cli/update-command-service-maintenance.js";
import * as servicePlan from "../cli/update-cli/update-command-service-plan.js";
import * as serviceRevalidation from "../cli/update-cli/update-command-service-revalidation.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { buildTaskScript } from "../daemon/schtasks-layout.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import * as commandExec from "../process/exec.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createCommandResult } from "../test-utils/process-result.js";
import * as configFlow from "./doctor-config-flow.js";
import { useDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import { doctorCommand } from "./doctor.js";

vi.mock("../infra/container-environment.js", async (original) => ({
  ...(await original<typeof import("../infra/container-environment.js")>()),
  isContainerEnvironment: () => false,
}));
vi.mock("../flows/doctor-health-maintenance-steps.js", async (original) => ({
  ...(await original<typeof import("../flows/doctor-health-maintenance-steps.js")>()),
  runDoctorPreStopMaintenance: async () => {},
}));
vi.mock("../cli/daemon-cli/restart-health.js", async (original) => ({
  ...(await original<typeof import("../cli/daemon-cli/restart-health.js")>()),
  inspectGatewayRestart: vi.fn(async () => ({ healthy: true })),
  waitForGatewayHealthyRestart: vi.fn(async () => ({ outcome: "ready", healthy: true })),
}));

vi.mock("../flows/doctor-health-contributions.js", async (original) => ({
  ...(await original<typeof import("../flows/doctor-health-contributions.js")>()),
  runDoctorHealthContributions: async (
    ctx: import("../flows/doctor-health-contribution-types.js").DoctorHealthFlowContext,
  ) => {
    const { runInitialConfigWriteHealth } =
      await import("../flows/doctor-health-contribution-runners.config.js");
    await runInitialConfigWriteHealth(ctx);
  },
  runDoctorAfterRestartContributions: async () => {},
}));

vi.mock("./doctor-ui.js", async (original) => ({
  ...(await original<typeof import("./doctor-ui.js")>()),
  maybeRepairUiProtocolFreshness: async () => {},
}));

const { mockMaintenanceService, mockRegisteredWindowsLauncher, mocks } =
  await import("../cli/update-cli/update-command-service-maintenance.test-support.js");

const withHome = useDoctorConfigPreflightHome();
const legacy = {
  gateway: { mode: "local" },
  skills: {
    load: { watch: false },
    workshop: { autonomous: { mode: "off", channelNotices: true }, maxSkillBytes: 8000 },
  },
  plugins: {
    entries: { "skill-workshop": { enabled: true, config: { autonomous: { mode: "propose" } } } },
  },
  meta: { migrations: { skillWorkshopPlugin: true } },
};
it.each([
  { scenario: "access denied", hresult: -2147024891 },
  { scenario: "other native failure", hresult: -2147024894 },
  { scenario: "admitted", hresult: undefined },
])(
  "reports $scenario through Doctor with simulated Windows native operations",
  async ({ hresult }) => {
    await withHome(async (home) => {
      const configPath = await writeOpenClawConfig(home, legacy);
      const before = await fs.readFile(configPath, "utf8");
      const mutations: string[] = [];
      let attempts = 0;
      let enabled = true;
      await withEnvAsync({ USERPROFILE: home, APPDATA: path.join(home, "AppData") }, async () => {
        const prepare = serviceMaintenance.maybeStopManagedServiceBeforeMutableUpdate;
        const native = async <T>(operation: () => Promise<T>) => {
          const previous = process.platform;
          vi.spyOn(process, "platform", "get").mockReturnValue("win32");
          try {
            return await operation();
          } finally {
            vi.spyOn(process, "platform", "get").mockReturnValue(previous);
          }
        };
        vi.spyOn(
          serviceMaintenance,
          "maybeStopManagedServiceBeforeMutableUpdate",
        ).mockImplementation(async (params) => {
          return await native(() => prepare(params));
        });
        const readService = servicePlan.readGatewayServiceStateForUpdate;
        vi.spyOn(servicePlan, "readGatewayServiceStateForUpdate").mockImplementation((...args) =>
          native(() => readService(...args)),
        );
        const revalidate = serviceRevalidation.revalidateManagedGatewayServiceAfterUpdate;
        vi.spyOn(
          serviceRevalidation,
          "revalidateManagedGatewayServiceAfterUpdate",
        ).mockImplementation((params) => native(() => revalidate(params)));
        mocks.taskState = 3;
        mocks.taskScriptPath = path.join(home, "gateway.cmd");
        const command = mockRegisteredWindowsLauncher(home);
        await fs.writeFile(mocks.taskScriptPath, buildTaskScript(command));
        const service = mockMaintenanceService(home, {
          readCommand: async () => command,
          readRuntime: async () => ({ status: "stopped" }),
        });
        vi.spyOn(commandExec, "runCommandWithTimeout").mockImplementation(async (argv) => {
          if (argv[0] === "schtasks" && argv.includes("/Query")) {
            return createCommandResult({
              stdout: `<Task><Settings><Enabled>${enabled}</Enabled></Settings></Task>`,
            });
          }
          const marker = argv.indexOf("-EncodedCommand");
          if (marker >= 0) {
            const script = Buffer.from(argv[marker + 1]!, "base64").toString("utf16le");
            const suspend = script.includes("$task.Enabled=$false");
            const resume = script.includes("$task.Enabled=$true");
            if (suspend || resume) {
              if (suspend) {
                attempts++;
              }
              if (hresult !== undefined && suspend) {
                return createCommandResult({
                  code: 1,
                  stdout: String(hresult),
                  stderr: "Access is denied.",
                });
              }
              enabled = resume;
              mocks.taskState = enabled ? 3 : 1;
              mutations.push(resume ? "enable" : "disable");
              return createCommandResult();
            }
          }
          throw new Error("Unexpected native command: " + argv.join(" "));
        });
        const migration = vi.spyOn(configFlow, "loadAndMaybeMigrateDoctorConfig");
        let failure: unknown;
        try {
          await doctorCommand(
            {
              log: vi.fn(),
              error: vi.fn(),
              exit: (code) => {
                throw new Error("exit:" + code);
              },
            },
            { repair: true, yes: true, nonInteractive: true },
          );
        } catch (error) {
          failure = error;
        }
        const savedText = await fs.readFile(configPath, "utf8");
        const saved = JSON.parse(savedText);
        expect(attempts).toBe(1);
        if (hresult !== undefined) {
          expect(failure).toBeInstanceOf(DoctorMaintenanceRefusalError);
          expect(failure).toMatchObject({
            refusal: { kind: "deferred", reason: "admission-unavailable" },
          });
          const message = String(failure);
          if (hresult === -2147024891) {
            expect(failure).toMatchObject({
              cause: {
                name: "GatewayServiceUpdateOwnershipError",
                failureFacts: [
                  expect.objectContaining({ code: "windows-task-elevation-required" }),
                ],
                cause: {
                  code: "EACCES",
                  message: "Scheduled Task disable failed: Access is denied.",
                },
              },
            });
            expect(message).toContain(
              "Windows Task Scheduler denied access while suspending Gateway task autostart",
            );
            expect(message).toContain("Config migration has not started");
            expect(message).toContain("openclaw doctor --fix");
            expect(message).toContain("elevated terminal (Run as administrator)");
            expect(message).toContain(
              "same account, installation, profile, and state/config paths",
            );
            expect(message).not.toContain("openclaw update");
            expect(message).not.toContain("npm i -g");
            expect(message).not.toContain("Stop the Gateway service");
          } else {
            expect(message).toContain("Scheduled Task disable failed");
            expect(message).not.toContain("elevated terminal");
          }
          expect(migration).not.toHaveBeenCalled();
          expect(savedText).toBe(before);
          expect(mutations).toEqual(hresult === -2147024891 ? [] : ["enable"]);
        } else {
          expect(failure).toBeUndefined();
          expect(migration).toHaveBeenCalledTimes(1);
          expect(saved.skills).toEqual({ load: { watch: false } });
          expect(saved.plugins.entries["skill-workshop"]).toEqual({
            enabled: true,
            config: {
              autonomous: { mode: "propose", channelNotices: true },
              maxSkillBytes: 8000,
            },
          });
          expect(saved.meta.migrations.skillWorkshopPlugin).toBe(true);
          expect(mutations).toEqual(["disable", "enable"]);
        }
        expect(enabled).toBe(true);
        expect(service.stop).not.toHaveBeenCalled();
      });
    });
  },
  60_000,
);
