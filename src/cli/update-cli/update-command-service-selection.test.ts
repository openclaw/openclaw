import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MACOS_APP_INSTALL_OWNER_MARKER } from "../../commands/test-runtime-config-helpers.js";
import { resolveConfigPath, resolveStateDir } from "../../config/paths.js";
import * as managedGatewayBindings from "../../daemon/managed-gateway-bindings.js";
import { mockSelectedLaunchAgent } from "../../daemon/managed-gateway-sibling.test-support.js";
import * as nodeService from "../../daemon/node-service.js";
import * as runtimePaths from "../../daemon/runtime-paths.js";
import { resolveStartupEntryPaths } from "../../daemon/schtasks-layout.js";
import * as service from "../../daemon/service.js";
import {
  createMockGatewayService,
  mockSystemAccountHome,
} from "../../daemon/service.test-helpers.js";
import * as supervision from "../../infra/gateway-supervision.js";
import { writePackageRoot } from "../../infra/package-update-steps.test-support.js";
import { CONTROL_PLANE_UPDATE_SENTINEL_META_ENV } from "../../infra/update-control-plane-sentinel.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import { defaultRuntime } from "../../runtime.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { writeLauncher } from "../../update/launcher.js";
import * as updateStore from "../../update/store.js";
import { resolvePrefix, switchLink } from "../../update/store.js";
import * as shared from "./shared.js";
import {
  prepareUpdateCommand,
  resolveUpdateCommandAdmissionEnv,
  resolveUpdateCommandAdmissionRoot,
} from "./update-command-run.js";
import { previewUpdateCommand } from "./update-command-schema.js";
import { withServiceHome } from "./update-command-service-home.test-support.js";
import { maybeStopManagedServiceBeforeMutableUpdate } from "./update-command-service-maintenance.js";
import { resolveManagedServicePackageUpdatePlan } from "./update-command-service-plan.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
type Scenario = {
  platform: NodeJS.Platform;
  fault?: string;
  runtime?: "node" | "bun";
  definition?:
    | "plain"
    | "empty"
    | "managedDefinition"
    | "managedOverrides"
    | "launcher"
    | "reset"
    | "opaque";
  sameRoot?: boolean;
};
const cases: Scenario[] = [
  { platform: "linux", fault: "missing manager UID" },
  { platform: "linux", fault: "invalid manager UID" },
  { platform: "linux", fault: "oversized command" },
  { platform: "linux" },
  { platform: "darwin" },
  { platform: "linux", fault: "sealed definition" },
  { platform: "linux", fault: "source checkout" },
  { platform: "win32" },
  { platform: "win32", sameRoot: true },
  { platform: "linux", definition: "managedOverrides" },
  { platform: "linux", definition: "managedDefinition" },
  { platform: "linux", definition: "launcher" },
  { platform: "linux", definition: "reset" },
  { platform: "linux", definition: "opaque" },
  { platform: "linux", definition: "empty" },
  { platform: "linux", definition: "empty", runtime: "bun" },
  { platform: "linux", fault: "app owner" },
  { platform: "linux", fault: "app owner", runtime: "bun" },
  { platform: "linux", fault: "management refused" },
];

it.each(cases)(
  "selects verified service state: %j",
  ({ platform, fault, runtime = "node", definition = "plain", sameRoot }) =>
    withServiceHome(async (home) => {
      const recorded = path.join(home, "service");
      const requested = sameRoot ? recorded : path.join(home, "invoking");
      const recordedNode = path.join(home, "bin", runtime);
      const entrypoint = path.join(recorded, "dist", "index.js");
      const recordedState = path.join(home, ".openclaw-recorded");
      for (const root of new Set([requested, recorded])) {
        await writePackageRoot(root, "1.0.0");
      }
      if (fault === "source checkout") {
        await fs.writeFile(path.join(recorded, ".git"), "gitdir: fixture\n");
        await Promise.all(["src", "extensions"].map((dir) => fs.mkdir(path.join(recorded, dir))));
      }
      if (fault === "app owner") {
        await fs.writeFile(
          path.join(recorded, "openclaw-install-owner.json"),
          MACOS_APP_INSTALL_OWNER_MARKER,
        );
      }
      for (const key of [
        "OPENCLAW_UPDATE_POST_CORE",
        "OPENCLAW_UPDATE_RUN_ID",
        CONTROL_PLANE_UPDATE_SENTINEL_META_ENV,
      ]) {
        vi.stubEnv(key, undefined);
      }
      mockProcessPlatform(platform);
      mockSystemAccountHome();
      vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(requested);
      const pin = vi
        .spyOn(runtimePaths, "resolvePinnedDaemonRuntimePath")
        .mockImplementation(async (value) => value);
      const command = {
        programArguments: [recordedNode, entrypoint, "gateway"],
        environment: {
          OPENCLAW_PROFILE: "recorded",
          OPENCLAW_STATE_DIR: recordedState,
          OPENCLAW_CONFIG_PATH: path.join(recordedState, "openclaw.json"),
          ...(runtime === "bun" ? { OPENCLAW_SQLITE_LIBRARY: "/fixture/sqlite.dylib" } : {}),
          ...(fault === "oversized command" ? { PADDING: "x".repeat(4 * 1024 * 1024) } : {}),
        },
        ...(platform === "win32" ? { sourcePath: path.join(home, "gateway.cmd") } : {}),
      };
      const native = createMockGatewayService({
        isLoaded: async () => true,
        readCommand: vi.fn(async () => ({
          ...command,
          ...(definition !== "plain" ? { managedDefinition: command } : {}),
          ...(definition === "empty" ? { managedOverrides: {} } : {}),
          ...(definition === "launcher"
            ? { managedOverrides: { launcher: "command" as const } }
            : {}),
          ...(definition === "reset"
            ? { managedOverrides: { environment: { resetInline: true as const } } }
            : {}),
          ...(definition === "opaque" ? { managedOverrides: { environment: true as const } } : {}),
          ...(definition === "managedOverrides"
            ? { managedOverrides: { environment: { keys: ["OPENCLAW_PROFILE"] } } }
            : {}),
        })),
        readRuntime: async () => ({
          status: "stopped",
          systemd: {
            managerUid:
              fault === "missing manager UID"
                ? undefined
                : fault === "invalid manager UID"
                  ? -1
                  : 2001,
          },
        }),
        readDefinitionMutationCapability: async () =>
          fault === "sealed definition"
            ? { kind: "sealed", reason: "foreign-owner" }
            : { kind: "writable" },
      });
      vi.spyOn(service, "resolveGatewayService").mockReturnValue(native);
      if (fault === "management refused") {
        vi.spyOn(supervision, "assertGatewayServiceMutationAllowed").mockImplementation(() => {
          throw new Error("fixture supervisor owns service");
        });
        expect(await resolveManagedServicePackageUpdatePlan({ root: requested })).toEqual({
          rootRedirect: null,
          serviceUnitTarget: "not inspected (service management unavailable)",
        });
        expect(native.readCommand).not.toHaveBeenCalled();
        return;
      }
      if (fault === "app owner") {
        await expect(prepareUpdateCommand({ dryRun: true })).rejects.toMatchObject({
          name: "GatewayServiceUpdateOwnershipError",
          message: "Managed by OpenClaw.app. Update OpenClaw.app to update this Gateway.",
          failureFacts: [expect.objectContaining({ code: "service-mutation-refused" })],
        });
        expect(pin).not.toHaveBeenCalled();
        return;
      }
      const prepared = await prepareUpdateCommand({ dryRun: true });
      const admissionRoot = resolveUpdateCommandAdmissionRoot(prepared);
      const env = await resolveUpdateCommandAdmissionEnv({ root: admissionRoot, opts: {} });
      const selected = !fault || fault === "sealed definition";
      const rebind =
        selected &&
        !sameRoot &&
        runtime === "node" &&
        platform !== "win32" &&
        fault !== "sealed definition" &&
        (definition === "plain" || definition === "empty" || definition === "managedOverrides");
      const redirect = selected && !sameRoot && !rebind;
      const state = selected ? recordedState : path.join(home, ".openclaw");
      expect({
        root: prepared.servicePlan?.rootRedirect?.root ?? prepared.discoveredRoot,
        admissionRoot,
        rebindRoot: prepared.servicePlan?.serviceRoot,
        node: prepared.servicePlan?.nodeRunner,
        state: resolveStateDir(env),
        config: resolveConfigPath(env),
      }).toEqual({
        root: redirect ? recorded : requested,
        admissionRoot: selected ? recorded : requested,
        rebindRoot: rebind ? recorded : undefined,
        node: selected ? recordedNode : undefined,
        state,
        config: path.join(state, "openclaw.json"),
      });
      if (selected) {
        expect(prepared.servicePlan?.rootRedirect).toEqual(
          redirect ? { root: recorded, previousRoot: requested } : null,
        );
        expect(prepared.servicePlan?.serviceUnitTarget).toBe(entrypoint);
      }
      const inspection = await maybeStopManagedServiceBeforeMutableUpdate({
        root: admissionRoot,
        updateInstallKind: "package",
        shouldRestart: true,
        phase: "inspect",
        jsonMode: true,
      });
      expect(inspection.serviceUpdateVerdict?.kind).toBe(
        fault === "source checkout" ? "foreign" : selected ? "owned" : "unavailable",
      );
      if (selected) {
        expect(inspection.serviceUpdateVerdict).toMatchObject({
          root: recorded,
          refreshDefinition: fault !== "sealed definition",
        });
      } else if (fault !== "source checkout") {
        expect(inspection.serviceMutationSkipMessage).toContain("openclaw gateway stop");
        expect(inspection.serviceEnv).toBeUndefined();
      }
      expect(native.stop).not.toHaveBeenCalled();
      await expect(fs.stat(recordedState)).rejects.toMatchObject({ code: "ENOENT" });
    }),
);

it.each([
  ...(
    [
      {
        label: "already-current package during trial",
        target: "current-trial",
        running: true,
        blocked: false,
      },
      {
        label: "already-current package during restoring",
        target: "current-restoring",
        running: true,
        blocked: false,
      },
      {
        label: "already-current idle package",
        target: "current-idle",
        running: true,
        blocked: false,
      },
      {
        label: "selected direct-slot task",
        target: "selected-direct",
        running: true,
        blocked: true,
      },
      { label: "live sibling via slot junction", target: "slot", running: true, blocked: true },
      {
        label: "live sibling via resolved release",
        target: "resolved",
        running: true,
        blocked: true,
      },
      {
        label: "stopped sibling via slot junction",
        target: "slot",
        running: false,
        blocked: false,
      },
      {
        label: "node-only pending receipt without a selected release",
        target: "node-only",
        running: false,
        blocked: false,
      },
      {
        label: "artifact identity requires private preparation",
        target: "artifact",
        running: true,
        blocked: false,
      },
      {
        label: "artifact preview names the exact Startup consumer",
        target: "artifact-startup",
        running: true,
        blocked: false,
      },
      {
        label: "distinct Startup consumer for selected profile",
        target: "startup-other",
        running: true,
        blocked: true,
      },
      {
        label: "Startup entry observing selected task",
        target: "startup-selected",
        running: true,
        blocked: false,
      },
    ] as const
  ).map((scenario) => Object.assign({ platform: "win32" as const }, scenario)),
  {
    label: "selected direct LaunchAgent",
    target: "selected-direct",
    running: true,
    blocked: true,
    platform: "darwin",
  },
] as const)(
  "dry-run preview reports $platform live sibling sharing prepared-release slot ($label)",
  ({ target, running, blocked, platform }) =>
    withServiceHome(async (home) => {
      mockProcessPlatform(platform);
      const prefix = resolvePrefix();
      const nodeOnly = target === "node-only";
      const current = target.startsWith("current-");
      let selectedDirect = target === "selected-direct" || target === "artifact";
      let selectedLive = true;
      const phase =
        target === "current-trial"
          ? "trial"
          : target === "current-restoring"
            ? "restoring"
            : undefined;
      const native = createMockGatewayService();
      if (current) {
        vi.spyOn(service, "resolveGatewayService").mockReturnValue(native);
      }
      const servingRoot = nodeOnly
        ? path.join(home, "node-only-package")
        : path.join(prefix, "releases", "serving", "openclaw");
      await writePackageRoot(servingRoot, "2026.11.20");
      await fs.mkdir(path.join(servingRoot, "dist"), { recursive: true });
      await fs.writeFile(path.join(servingRoot, "dist", "index.js"), "");
      const slot = path.join(prefix, "openclaw");
      if (nodeOnly) {
        vi.spyOn(service, "resolveGatewayService").mockReturnValue(
          createMockGatewayService({ hasInstalledDefinition: async () => false }),
        );
        vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(
          createMockGatewayService({ hasInstalledDefinition: async () => true }),
        );
        await fs.mkdir(path.join(prefix, "releases"), { recursive: true });
        await updateStore.writeTrial(
          {
            v: 2,
            runId: "unstarted-node-only",
            phase: "pending",
            attempts: 0,
            createdAt: 0,
            previous: path.relative(prefix, servingRoot),
            target: "releases/unstarted/openclaw",
            version: "2026.11.21",
          },
          prefix,
        );
      } else {
        await switchLink(path.relative(prefix, servingRoot), prefix);
      }
      if (phase) {
        const otherRoot = path.join(prefix, "releases", "other", "openclaw");
        await writePackageRoot(otherRoot, phase === "trial" ? "2026.11.19" : "2026.11.21");
        await updateStore.writeTrial(
          {
            v: 2,
            runId: "active-package",
            phase,
            attempts: 1,
            createdAt: 0,
            previous: path.relative(prefix, phase === "trial" ? otherRoot : servingRoot),
            target: path.relative(prefix, phase === "trial" ? servingRoot : otherRoot),
            version: phase === "trial" ? "2026.11.20" : "2026.11.21",
          },
          prefix,
        );
      }
      const launcher = await writeLauncher(prefix);
      const launcherBefore = await fs.readFile(launcher, "utf8");
      const trialBytes = phase
        ? await fs.readFile(path.join(prefix, "releases", ".trial"), "utf8")
        : undefined;
      const trialBefore = await updateStore.readTrial(prefix);
      const slotBefore = nodeOnly ? undefined : await fs.readlink(slot);
      const resolvedServing = await fs.realpath(servingRoot);

      const selectedBinding = {
        scope: "system" as const,
        env: { USERPROFILE: home, OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway" },
      };
      const startup = resolveStartupEntryPaths(process.env)[0]!;
      const startupCase =
        target === "startup-other" ||
        target === "startup-selected" ||
        target === "artifact-startup";
      const artifact = target === "artifact" || target === "artifact-startup";
      const siblingBinding = {
        ...(startupCase ? { windowsStartupEntry: startup } : {}),
        scope: "system" as const,
        env: {
          USERPROFILE: home,
          OPENCLAW_PROFILE: startupCase ? undefined : "sibling",
          OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway (sibling)",
        },
      };
      const discover = vi
        .spyOn(managedGatewayBindings, "discoverManagedGatewayBindings")
        .mockResolvedValue(selectedDirect ? [selectedBinding] : [selectedBinding, siblingBinding]);
      const siblingEntrypoint =
        target === "resolved"
          ? path.join(resolvedServing, "dist", "index.js")
          : path.join(slot, "dist", "index.js");
      const launchAgent =
        platform === "darwin"
          ? await mockSelectedLaunchAgent({
              env: process.env,
              args: () => [
                process.execPath,
                selectedDirect ? path.join(slot, "dist", "index.js") : launcher,
                "gateway",
              ],
              loaded: () => selectedLive,
            })
          : undefined;
      const readBinding = managedGatewayBindings.readManagedGatewayBindingState;
      vi.spyOn(managedGatewayBindings, "readManagedGatewayBindingState").mockImplementation(
        async (binding, options) => {
          if (platform === "darwin") {
            return readBinding({ ...binding, env: { ...binding.env, HOME: home } }, options);
          }
          const isSibling =
            Boolean(binding.windowsStartupEntry) || binding.env.OPENCLAW_PROFILE === "sibling";
          const env = isSibling && !startupCase ? siblingBinding.env : selectedBinding.env;
          const live = isSibling ? running : selectedLive;
          return {
            env,
            installed: true,
            loadState: { status: "loaded" },
            running: live,
            command: {
              programArguments: [
                process.execPath,
                isSibling
                  ? siblingEntrypoint
                  : selectedDirect || current
                    ? path.join(slot, "dist", "index.js")
                    : launcher,
                "gateway",
                "--port",
                isSibling && !startupCase ? "18790" : "18789",
              ],
              environment: env,
              sourcePath: path.join(home, "gateway.cmd"),
              startupEntryPaths: [startup],
            },
            runtime: {
              status: live ? "running" : "stopped",
              ...(!live ? {} : { pid: isSibling && target !== "startup-selected" ? 102 : 101 }),
            },
          };
        },
      );
      const writeJson = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const staging = vi.spyOn(updateStore, "allocateStaging");

      const runPreview = () =>
        previewUpdateCommand({
          runId: "preview-sibling-test",
          opts: { dryRun: true, json: true },
          updateStepTimeoutMs: 10_000,
          target: {
            root: nodeOnly ? servingRoot : slot,
            mode: "npm",
            updateInstallKind: "package",
            switchToGit: false,
            switchToPackage: false,
            channel: "beta",
            storedChannel: "beta",
            tag: artifact ? "./candidate.tgz" : "beta",
            explicitTag: artifact ? "./candidate.tgz" : null,
            currentVersion: "2026.11.20",
            targetVersion: artifact ? null : current ? "2026.11.20" : "2026.11.21",
            packageAlreadyCurrent: current,
            downgradeRisk: false,
            previewFrontend: nodeOnly ? undefined : path.join(home, "npm", "openclaw"),
          } as unknown as Parameters<typeof previewUpdateCommand>[0]["target"],
          prepared: {
            shouldRestart: true,
            installKind: "package",
            requestedChannel: null,
            controlPlaneUpdateSentinelMeta: null,
            packageActivationNotes: [],
            nodeSecurityWarning: undefined,
          },
          preflight: {
            packageSchemaPreflight: { incompatible: [], indeterminate: [] },
            preflightNotes: [],
            preflightFailures: [],
            service: undefined,
            gitPin: undefined,
            releaseVersion: undefined,
          },
        });

      await runPreview();
      if (target === "selected-direct") {
        const livePreview = writeJson.mock.calls[0]?.[0];
        selectedLive = false;
        discover.mockResolvedValue([]);
        writeJson.mockClear();
        await runPreview();
        expect(writeJson.mock.calls[0]?.[0]).toMatchObject({
          failures: [expect.objectContaining({ reason: "service-pins-release" })],
        });
        expect(livePreview).toMatchObject({
          failures: [expect.objectContaining({ reason: "service-pins-release" })],
        });
      }
      expect(writeJson).toHaveBeenCalledOnce();
      expect(staging).not.toHaveBeenCalled();
      if (nodeOnly) {
        expect(discover).not.toHaveBeenCalled();
        expect(await fs.lstat(slot).catch(() => null)).toBeNull();
        expect(await updateStore.readTrial(prefix)).toEqual(trialBefore);
      }
      if (current) {
        expect(discover).not.toHaveBeenCalled();
        expect(await fs.readlink(slot)).toBe(slotBefore);
        expect(await updateStore.readTrial(prefix)).toEqual(trialBefore);
        expect(await fs.readFile(launcher!, "utf8")).toBe(launcherBefore);
        if (phase) {
          expect(await fs.readFile(path.join(prefix, "releases", ".trial"), "utf8")).toBe(
            trialBytes,
          );
        }
        for (const method of [
          "stage",
          "install",
          "uninstall",
          "start",
          "stop",
          "restart",
        ] as const) {
          expect(native[method]).not.toHaveBeenCalled();
        }
      }
      expect(await fs.readFile(launcher, "utf8")).toBe(launcherBefore);
      expect(await updateStore.readTrial(prefix)).toEqual(trialBefore);
      const preview = writeJson.mock.calls[0]?.[0] as {
        actions: string[];
        failures?: Array<{ reason: string; message: string; failureFacts?: unknown[] }>;
        notes: string[];
      };
      const description = startupCase
        ? `Startup entry ${JSON.stringify(startup)}`
        : selectedDirect
          ? launchAgent
            ? `Installed LaunchAgent "${launchAgent.label}"`
            : 'Scheduled Task "OpenClaw Gateway"'
          : 'Scheduled Task "OpenClaw Gateway (sibling)"';
      if (phase) {
        expect(preview.failures).toEqual([
          expect.objectContaining({
            reason: "update-running",
            message:
              "Another update is switching releases. Wait for the Gateway to finish starting, then update again.",
          }),
        ]);
      } else if (target === "selected-direct") {
        expect(preview.failures).toEqual([
          expect.objectContaining({
            reason: "service-pins-release",
            message: expect.stringContaining(description),
          }),
        ]);
        expect(preview.notes).toContainEqual(
          expect.stringContaining("Stopping this service and retrying is not sufficient."),
        );
      } else if (blocked) {
        expect(preview.failures).toEqual([
          expect.objectContaining({
            reason: "runtime-artifact-publication",
            message: expect.stringContaining(description),
            failureFacts: expect.arrayContaining([
              expect.objectContaining({
                check: "shared-install-gateway",
                code: "runtime-artifact-publication",
                message: startupCase
                  ? "Startup entry [redacted-path]"
                  : expect.stringContaining(description),
              }),
            ]),
          }),
        ]);
        expect(preview.notes).toEqual(
          expect.arrayContaining([expect.stringContaining(`Would refuse update: ${description}`)]),
        );
      } else {
        expect(preview.failures).toBeUndefined();
        if (current) {
          expect(preview.actions).toContain(
            "Core 2026.11.20 is already current; check for plugin updates on the serving release",
          );
        }
        if (artifact) {
          expect(preview.notes).toContainEqual(expect.stringContaining(description));
          expect(preview.notes).toContainEqual(
            expect.stringContaining("If the target changes the serving release"),
          );
          expect(preview.notes.some((note) => note.startsWith("Would refuse update:"))).toBe(false);
          expect(preview.notes).toContainEqual(
            expect.stringContaining(
              selectedDirect
                ? "Stopping this service and retrying is not sufficient."
                : "Stop that Gateway, retry the update, then start it again.",
            ),
          );
        }
      }
      if (launchAgent) {
        // The installed definition is only eligibility evidence, never a live sibling.
        await fs.writeFile(
          path.join(path.dirname(launchAgent.plistPath), "ai.openclaw.other.plist"),
          (await fs.readFile(launchAgent.plistPath, "utf8")).replaceAll(
            launchAgent.label,
            "ai.openclaw.other",
          ),
        );
        discover.mockResolvedValue([{ env: { HOME: home, OPENCLAW_PROFILE: "other" } }]);
        for (const definition of ["different-label", "absent", "launcher"] as const) {
          if (definition === "absent") {
            await fs.unlink(launchAgent.plistPath);
          } else {
            selectedDirect = definition !== "launcher";
            await launchAgent.writeDefinition(
              definition === "different-label" ? "ai.openclaw.other" : undefined,
            );
          }
          writeJson.mockClear();
          await runPreview();
          expect(writeJson.mock.calls[0]?.[0]).not.toHaveProperty("failures");
        }
        launchAgent.decode.mockClear();
        launchAgent.probe.mockResolvedValueOnce({
          code: 1,
          stdout: "",
          stderr: "Operation not permitted",
          termination: "exit",
        });
        await runPreview();
        expect(launchAgent.decode).not.toHaveBeenCalled();
        const cleanupError = new CommandProcessCleanupError();
        launchAgent.decode.mockRejectedValueOnce(cleanupError);
        await expect(runPreview()).rejects.toBe(cleanupError);
        expect(await fs.readlink(slot)).toBe(slotBefore);
        expect(await fs.readFile(launcher, "utf8")).toBe(launcherBefore);
        expect(await updateStore.readTrial(prefix)).toEqual(trialBefore);
        expect(staging).not.toHaveBeenCalled();
      }
    }),
);
