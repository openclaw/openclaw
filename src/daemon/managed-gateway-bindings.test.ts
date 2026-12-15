import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveLiveManagedGatewayDistFence } from "../../scripts/lib/live-gateway-dist-fence.mts";
import type { PreManagedServiceStop } from "../cli/update-cli/update-command-service-context-types.js";
import { inspectManagedGatewayServiceBeforeUpdate } from "../cli/update-cli/update-command-service-plan.js";
import { assertManagedGatewayArtifactPublication } from "../cli/update-cli/update-command-service-revalidation.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import * as nativeExec from "../process/exec.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import * as inventory from "./inspect.js";
import * as launchdExec from "./launchd-exec.js";
import { buildLaunchAgentPlist } from "./launchd-plist.js";
import { decodeLaunchAgentPlistFixture } from "./launchd-plist.test-support.js";
import {
  readCorrespondingLaunchAgentCommand,
  readInstalledLaunchAgentCommand,
} from "./launchd-runtime.js";
import { resolveLaunchAgentEnvironmentReadOptions } from "./launchd-service-files.js";
import {
  discoverManagedGatewayBindings,
  readManagedGatewayBindingState,
} from "./managed-gateway-bindings.js";
import { mockSelectedLaunchAgent } from "./managed-gateway-sibling.test-support.js";
import { readGatewayServiceState, resolveGatewayService } from "./service.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  { loaded: "system", target: "system", edited: false, refused: true },
  { loaded: "system", target: "local", edited: false, refused: false },
  { loaded: "system", target: "system", edited: false, refused: false, observation: "stopped" },
  { loaded: "system", target: "system", edited: false, refused: true, observation: "mismatch" },
  { loaded: "system", target: "local", edited: false, refused: false, observation: "mismatch" },
  {
    loaded: "system",
    target: "system",
    edited: false,
    refused: false,
    observation: "mismatch-stopped",
  },
  { loaded: "system", target: "system", edited: false, refused: true, observation: "uncertain" },
  { loaded: "local", target: "local", edited: false, refused: true },
  { loaded: "local", target: "global", edited: false, refused: false },
  { loaded: "global", target: "local", edited: false, refused: false },
  { loaded: "global", target: "global", edited: false, refused: true },
  { loaded: "local", target: "local", edited: true, refused: true },
  { loaded: "local", target: "local", edited: false, refused: false, selected: "generated" },
  {
    loaded: "local",
    target: "local",
    edited: false,
    refused: true,
    selected: "generated",
    observation: "mismatch",
  },
  { loaded: "local", target: "local", edited: false, refused: false, selected: "native logging" },
  { loaded: "local", target: "local", edited: false, refused: false, selected: "authored logging" },
  { loaded: "local", target: "local", edited: false, refused: true, selected: "changed logging" },
  { loaded: "local", target: "local", edited: false, refused: true, selected: "extra environment" },
  {
    loaded: "local",
    target: "local",
    edited: false,
    refused: true,
    selected: "wrong native marker",
  },
  { loaded: "local", target: "local", edited: false, refused: true, selected: "changed env file" },
  {
    loaded: "global",
    target: "global",
    edited: false,
    refused: true,
    selected: "other definition",
  },
  { loaded: "local", target: "local", edited: false, refused: true, selected: "changed argv zero" },
  { loaded: "local", target: "local", edited: false, refused: false, selected: "explicit Program" },
  { loaded: "global", target: "global", edited: false, refused: true, customLabel: true },
] as const)(
  "uses the loaded launchd definition: loaded=$loaded target=$target edited=$edited selected=$selected custom=$customLabel observation=$observation",
  async (scenario) =>
    withTestDir({ prefix: "launchd-loaded-install-" }, async (directory) => {
      mockProcessPlatform("darwin");
      const home = path.join(directory, "home");
      const customLabel = "customLabel" in scenario;
      const label = customLabel ? "org.example.shared-proof" : "ai.openclaw.shared-proof";
      const locations = {
        local: {
          root: path.join(directory, "local-install"),
          plist: path.join(home, "Library", "LaunchAgents", `${label}.plist`),
        },
        global: {
          root: path.join(directory, "global-install"),
          plist: path.join(directory, "global", "Library", "LaunchAgents", `${label}.plist`),
        },
      };
      const systemPlist = `/Library/LaunchDaemons/${label}.plist`;
      const systemFixturePlist = path.join(directory, "system.plist");
      const allLocations = {
        ...locations,
        system: { root: path.join(directory, "system-install"), plist: systemPlist },
      };
      for (const location of Object.values(allLocations)) {
        await fs.mkdir(path.join(location.root, "dist"), { recursive: true });
        await fs.writeFile(
          path.join(location.root, "package.json"),
          JSON.stringify({ name: "openclaw", version: "1.0.0" }),
        );
        await fs.writeFile(
          path.join(location.root, "dist", "entry.js"),
          "// synthetic serving artifact\n",
        );
        if (location.plist !== systemPlist) {
          await fs.mkdir(path.dirname(location.plist), { recursive: true });
        }
      }
      const argv = (root: string) => [
        process.execPath,
        path.join(root, "dist", "entry.js"),
        "gateway",
      ];
      const environment = {
        ...(customLabel ? {} : { OPENCLAW_PROFILE: "shared-proof" }),
        OPENCLAW_SERVICE_MARKER: "openclaw",
        OPENCLAW_SERVICE_KIND: "gateway",
      };
      const selectedScenario = "selected" in scenario ? scenario.selected : undefined;
      const wrapped = selectedScenario && selectedScenario !== "explicit Program";
      const authoredLogging =
        selectedScenario === "authored logging" || selectedScenario === "changed logging"
          ? { OSLogRateLimit: "synthetic-authored-value" }
          : {};
      const rawArgv = (root: string) =>
        wrapped
          ? [
              "/bin/sh",
              path.join(root, "service-env", `${label}-env-wrapper.sh`),
              path.join(root, "service-env", `${label}.env`),
              ...argv(root),
            ]
          : selectedScenario === "explicit Program"
            ? [path.join(directory, "argv-zero", "node"), ...argv(root).slice(1)]
            : argv(root);
      for (const [kind, location] of Object.entries(allLocations)) {
        if (wrapped) {
          await fs.mkdir(path.join(location.root, "service-env"), { recursive: true });
          await fs.writeFile(
            path.join(location.root, "service-env", `${label}.env`),
            Object.entries(environment)
              .map(([name, value]) => `export ${name}='${value}'`)
              .join("\n"),
          );
        }
        let plist = buildLaunchAgentPlist({
          label,
          programArguments: rawArgv(
            scenario.edited && kind === "local" ? locations.global.root : location.root,
          ),
          environment: wrapped ? authoredLogging : environment,
          stdoutPath: path.join(directory, "stdout.log"),
          stderrPath: path.join(directory, "stderr.log"),
        });
        if (selectedScenario === "explicit Program") {
          const executable = process.execPath
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
          plist = plist.replace(
            "<key>ProgramArguments</key>",
            `<key>Program</key><string>${executable}</string>\n<key>ProgramArguments</key>`,
          );
        }
        await fs.writeFile(
          location.plist === systemPlist ? systemFixturePlist : location.plist,
          plist,
        );
      }
      const readFile = fs.readFile;
      vi.spyOn(fs, "readFile").mockImplementation((file, options) =>
        readFile(file === systemPlist ? systemFixturePlist : file, options),
      );
      vi.spyOn(inventory, "listManagedOpenClawGatewayServices").mockResolvedValue({
        services: [
          {
            platform: "darwin",
            label,
            detail: `plist: ${locations.local.plist}`,
            sourcePath: locations.local.plist,
            scope: "user",
            marker: "openclaw",
          },
          {
            platform: "darwin",
            label,
            detail: `plist: ${locations.global.plist}`,
            sourcePath: locations.global.plist,
            scope: "system",
            marker: "openclaw",
          },
          {
            platform: "darwin",
            label,
            detail: `plist: ${systemPlist}`,
            sourcePath: systemPlist,
            scope: "system",
            marker: "openclaw",
          },
        ],
        errors: [],
      });
      vi.spyOn(nativeExec, "runExec").mockImplementation(async (bin, args, options) => {
        expect(bin).toBe("/usr/bin/plutil");
        if (typeof options !== "object" || options.input === undefined) {
          throw new Error("Fixture requires captured plist bytes");
        }
        return decodeLaunchAgentPlistFixture(options.input, args[1]);
      });
      const guiDomain = `gui/${process.getuid?.() ?? 501}`;
      const domain = scenario.loaded === "system" ? "system" : guiDomain;
      const loaded = allLocations[scenario.loaded];
      const observation = "observation" in scenario ? scenario.observation : undefined;
      const sourceMismatch = observation?.startsWith("mismatch") ?? false;
      const observedPlist = sourceMismatch
        ? path.join(directory, "loaded-elsewhere.plist")
        : loaded.plist;
      const stopped = observation === "stopped" || observation === "mismatch-stopped";
      const cleanupError = new CommandProcessCleanupError();
      const print = [
        `${domain}/${label} = {`,
        `\tpath = ${observedPlist}`,
        `\ttype = ${scenario.loaded === "system" ? "LaunchDaemon" : "LaunchAgent"}`,
        `\tstate = ${stopped ? "exited" : "running"}`,
        ...(stopped ? [] : [`\tpid = ${process.pid}`]),
        `\tprogram = ${selectedScenario === "explicit Program" ? process.execPath : rawArgv(loaded.root)[0]}`,
        "\targuments = {",
        ...rawArgv(loaded.root).map(
          (arg, index) =>
            `\t\t${selectedScenario === "changed argv zero" && index === 0 ? "/different/argv-zero" : arg}`,
        ),
        "\t}",
        "\tenvironment = {",
        ...Object.entries(
          selectedScenario
            ? {
                ...(wrapped ? {} : environment),
                XPC_SERVICE_NAME:
                  selectedScenario === "wrong native marker" ? "another.job" : label,
                ...authoredLogging,
                ...(selectedScenario === "native logging" || selectedScenario === "changed logging"
                  ? { OSLogRateLimit: "synthetic-native-value" }
                  : {}),
                ...(selectedScenario === "extra environment"
                  ? { NODE_OPTIONS: "--inspect=0" }
                  : {}),
              }
            : environment,
        ).map(([name, value]) => `\t\t${name} => ${value}`),
        "\t}",
        "}",
      ].join("\n");
      const native = vi.spyOn(launchdExec, "execLaunchctl").mockImplementation(async (args) => {
        expect(args[0]).toBe("print");
        expect([`${guiDomain}/${label}`, `system/${label}`]).toContain(args[1]);
        if (args[1] === `${domain}/${label}` && observation === "uncertain") {
          throw cleanupError;
        }
        return args[1] === `${domain}/${label}`
          ? { code: 0, stdout: print, stderr: "", termination: "exit" }
          : { code: 113, stdout: "", stderr: "Could not find service", termination: "exit" };
      });
      let selected: PreManagedServiceStop | undefined;
      if (selectedScenario) {
        const state = await readGatewayServiceState(resolveGatewayService(), {
          env: { HOME: home, OPENCLAW_LAUNCHD_LABEL: label },
          requireEffective: true,
        });
        const verdict = await inspectManagedGatewayServiceBeforeUpdate({
          root: locations.local.root,
          state,
        });
        expect(verdict.kind).toBe("owned");
        selected = {
          inspected: true,
          runtimeInspected: true,
          running: true,
          stopped: false,
          servicePid: process.pid,
          serviceEnv: state.env,
          serviceUpdateVerdict: verdict,
        };
        if (selectedScenario === "changed env file") {
          await fs.appendFile(
            path.join(locations.local.root, "service-env", `${label}.env`),
            "\nexport NODE_OPTIONS='--inspect=0'\n",
          );
        }
      }
      const admission = assertManagedGatewayArtifactPublication({
        roots: [allLocations[scenario.target].root],
        env: { HOME: home },
        timeoutMs: 30_000,
        updateInstallKind: "package",
        shouldRestart: !selected,
        selected,
        assertCurrent: () => {},
      });
      if (observation === "uncertain") {
        await expect(admission).rejects.toBe(cleanupError);
        await expect(
          resolveLiveManagedGatewayDistFence(loaded.root, { env: { HOME: home } }),
        ).rejects.toBe(cleanupError);
        return;
      }
      if (scenario.refused) {
        await expect(admission).rejects.toMatchObject({ reason: "runtime-artifact-publication" });
        if (customLabel || scenario.loaded === "system" || sourceMismatch) {
          await expect(admission).rejects.toMatchObject({
            message: expect.stringContaining(
              `"${customLabel || wrapped ? label : "shared-proof"}"`,
            ),
            nextAction: expect.stringMatching(/Stop.*retry.*start/),
          });
        }
      } else {
        await expect(admission).resolves.toBeUndefined();
      }
      if (
        ((scenario.loaded === "global" || scenario.loaded === "system") && !selectedScenario) ||
        sourceMismatch
      ) {
        const fence = await resolveLiveManagedGatewayDistFence(allLocations[scenario.target].root, {
          env: { HOME: home, OPENCLAW_LAUNCHD_LABEL: label },
        });
        expect(fence.refuse).toBe(scenario.refused);
        if ((customLabel || scenario.loaded === "system" || sourceMismatch) && fence.refuse) {
          expect(fence.message).toContain(observedPlist);
          expect(fence.message).toContain(`${domain}/${label}`);
          expect(fence.message).not.toContain("`openclaw gateway stop`");
          expect(fence.message).not.toContain("`openclaw gateway start`");
        }
      }
      if ((scenario.loaded === "system" && scenario.refused) || sourceMismatch) {
        const state = await readManagedGatewayBindingState({
          env: { HOME: home, OPENCLAW_LAUNCHD_LABEL: label },
          launchAgentPlistPath: loaded.plist,
        });
        expect(state.launchAgent?.target).toBe(`${domain}/${label}`);
        expect(state.launchAgent?.sourcePath).toBe(observedPlist);
        expect(state.command?.sourcePath).toBe(observedPlist);
        expect(state.launchAgent).toBeDefined();
        await expect(
          readCorrespondingLaunchAgentCommand(
            { HOME: home, OPENCLAW_LAUNCHD_LABEL: label },
            state.launchAgent!,
            5_000,
          ),
        ).resolves.toBeNull();
        if (scenario.loaded === "system") {
          expect(
            inventory.renderGatewayServiceCleanupHints([
              {
                platform: "darwin",
                label,
                detail: `plist: ${systemPlist}`,
                sourcePath: systemPlist,
                scope: "system",
              },
            ]),
          ).toContain(`sudo launchctl bootout system/${label}`);
        }
      }
      if (scenario.loaded === "system") {
        expect(native).toHaveBeenCalledWith(["print", `system/${label}`], expect.any(Number));
      }
      expect(native).toHaveBeenCalled();
    }),
);

it.each([false, true])(
  "keeps invoking native selection first (strict=%s)",
  async (requireComplete) => {
    mockProcessPlatform("linux");
    const env = {
      HOME: "/synthetic/service-home",
      OPENCLAW_PROFILE: "selected",
      OPENCLAW_SYSTEMD_UNIT: "custom-selected.service",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/synthetic/selected-bus",
    };
    const sibling = {
      platform: "linux" as const,
      scope: "user" as const,
      label: "custom-sibling.service",
      detail: "unit: /synthetic/custom-sibling.service",
      sourcePath: "/synthetic/custom-sibling.service",
    };
    vi.spyOn(inventory, "listManagedOpenClawGatewayServices").mockResolvedValue({
      services: [sibling, sibling],
      errors: [],
    });
    const reads = vi
      .spyOn(fs, "readFile")
      .mockRejectedValue(new Error("Unexpected definition reread"));
    const bindings = await discoverManagedGatewayBindings(env, {
      requireComplete,
      includeInvoking: true,
    });
    expect(bindings).toHaveLength(2);
    expect(bindings[0]?.env).toEqual(env);
    expect(bindings[1]).toMatchObject({
      env: {
        OPENCLAW_SYSTEMD_UNIT: sibling.label,
        DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
      },
      systemdReadTarget: {
        scope: "user",
        unitName: sibling.label,
        unitPath: "/synthetic/custom-sibling.service",
      },
    });
    expect(bindings[1]?.env.OPENCLAW_PROFILE).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
  },
);

it("reads the selected installed command without granting loaded identity", () =>
  withTestDir({ prefix: "launchd-installed-command-" }, async (home) => {
    mockProcessPlatform("darwin");
    const env = { HOME: home, OPENCLAW_PROFILE: "selected" };
    let args = ["/different/argv-zero", "/release/dist/index.js", "gateway"];
    const fixture = await mockSelectedLaunchAgent({ env, args: () => args, loaded: () => false });
    const definition = await fs.readFile(fixture.plistPath, "utf8");
    await fs.writeFile(
      fixture.plistPath,
      definition.replace(
        "<key>ProgramArguments</key>",
        "<key>Program</key><string>/usr/local/bin/node</string><key>ProgramArguments</key>",
      ),
    );
    await expect(readInstalledLaunchAgentCommand(env)).resolves.toMatchObject({
      sourcePath: fixture.plistPath,
      programArguments: ["/usr/local/bin/node", ...args.slice(1)],
    });
    const layout = resolveLaunchAgentEnvironmentReadOptions(env, fixture.label);
    args = [
      "/bin/sh",
      layout.expectedEnvironmentWrapperPath,
      layout.expectedEnvironmentFilePath,
      "/usr/local/bin/node",
      "/release/dist/index.js",
      "gateway",
    ];
    await fixture.writeDefinition();
    await fs.mkdir(path.dirname(layout.expectedEnvironmentFilePath), { recursive: true });
    await fs.writeFile(layout.expectedEnvironmentFilePath, "export OPENCLAW_PROFILE='selected'\n");
    await expect(readInstalledLaunchAgentCommand(env)).resolves.toMatchObject({
      programArguments: args.slice(3),
      environment: { OPENCLAW_PROFILE: "selected" },
    });
    await expect(readManagedGatewayBindingState({ env })).resolves.toMatchObject({
      installed: false,
      loadState: { status: "not-loaded" },
      running: false,
      command: null,
    });
    await fs.unlink(layout.expectedEnvironmentFilePath);
    await expect(readInstalledLaunchAgentCommand(env)).rejects.toThrow();
  }));
