import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { auditGatewayInstallPreservation } from "../daemon/service-audit-preservation.js";
import type { ServiceDefinitionDrift } from "../daemon/service-audit-types.js";
import {
  buildSystemdUnit,
  parseSystemdExecStart,
  parseSystemdInlineEnvironment,
} from "../daemon/systemd-unit.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { buildGatewayInstallPlan } from "./daemon-install-helpers.js";
import { buildExpectedGatewayServicePlan } from "./doctor-gateway-runtime-plan.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it.skipIf(process.platform !== "linux")(
  "regenerates a saved systemd unit without stale Node shadowing or broad PATH reordering",
  async () => {
    const home = dirs.make("gateway-runtime-path-");
    const scratch = path.join(home, "scratch");
    fs.mkdirSync(scratch);
    vi.spyOn(os, "tmpdir").mockReturnValue(scratch);
    vi.spyOn(process, "cwd").mockReturnValue(scratch);

    const retired = path.join(home, "retired");
    const retiredAlias = path.join(home, "retired-alias");
    const selected = path.join(home, "selected");
    const tools = path.join(home, "tools");
    for (const dir of [retired, tools, selected]) {
      fs.mkdirSync(dir);
    }
    fs.symlinkSync(retired, retiredAlias);
    const executable = path.join(selected, "node");
    const oldExecutable = path.join(retired, "node");
    const actualNode = fs.realpathSync.native(resolveTestNodeExecPath());
    fs.copyFileSync(actualNode, executable, fs.constants.COPYFILE_FICLONE);
    function installFixture(dir: string, name: string, output: string) {
      fs.writeFileSync(
        path.join(dir, name),
        `#!/bin/sh
printf '%s' '${output}'
`,
        { mode: 0o755 },
      );
    }
    installFixture(retired, "node", "retired");
    installFixture(retired, "co-located", "retired");
    installFixture(selected, "co-located", "selected");
    installFixture(selected, "unrelated-tool", "selected");
    installFixture(tools, "unrelated-tool", "tools");

    const entrypoint = path.join(home, "dist", "index.js");
    fs.mkdirSync(path.dirname(entrypoint));
    fs.writeFileSync(entrypoint, "");
    const params = {
      runtime: "node" as const,
      runtimePath: executable,
      serviceCli: { executable, entrypoint },
      env: { HOME: home, OPENCLAW_STATE_DIR: home, TMPDIR: scratch },
      config: {},
      platform: "linux" as const,
      port: 18789,
    };
    const unitFile = path.join(home, "openclaw-gateway.service");
    const fresh = roundTrip(await buildGatewayInstallPlan(params));
    expect(fresh.environment.PATH!.split(":").slice(0, 4)).toEqual([
      selected,
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]);
    expect(run(fresh, "unrelated-tool")).toBe("selected");
    const wrapper = await buildGatewayInstallPlan({
      ...params,
      runtimePath: undefined,
      wrapperPath: executable,
    });
    expect(wrapper.programArguments[0]).toBe(executable);
    expect(wrapper.environment.PATH!.split(":").slice(0, 3)).toEqual([
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]);
    const savedPath = [retired, tools, selected, "/usr/local/bin", "/usr/bin", "/bin"].join(":");
    function roundTrip(command: {
      programArguments: string[];
      environment: Record<string, string | undefined>;
    }) {
      fs.writeFileSync(unitFile, buildSystemdUnit(command));
      const unit = fs.readFileSync(unitFile, "utf8");
      return {
        programArguments: parseSystemdExecStart(/^ExecStart=(.*)$/m.exec(unit)![1]!),
        environment: parseSystemdInlineEnvironment(unit),
      };
    }
    function run(command: ReturnType<typeof roundTrip>, name: string, args: string[] = []) {
      return execFileSync("/bin/sh", ["-c", 'exec "$@"', "fixture", name, ...args], {
        env: command.environment,
        encoding: "utf8",
      }).trim();
    }

    const saved = roundTrip({
      programArguments: [oldExecutable, entrypoint, "gateway", "--port", "18789"],
      environment: { PATH: savedPath, CUSTOM_SETTING: "keep" },
    });
    expect(run(saved, "node", ["-p", "process.execPath"])).toBe("retired");
    expect(run(saved, "unrelated-tool")).toBe("tools");
    expect(run(saved, "co-located")).toBe("retired");

    async function regenerate(existingCommand: typeof saved) {
      return await buildGatewayInstallPlan({
        ...params,
        existingCommand,
        existingEnvironment: existingCommand.environment,
      });
    }
    const repairedPlan = await regenerate(saved);
    const repaired = roundTrip(repairedPlan);
    expect(repaired.programArguments[0]).toBe(executable);
    expect(run(repaired, "node", ["-p", "process.execPath"])).toBe(executable);
    expect(run(repaired, "unrelated-tool")).toBe("tools");
    expect(run(repaired, "co-located")).toBe("selected");
    expect(repaired.environment.PATH!.split(":")).toEqual([
      ...fresh.environment
        .PATH!.split(":")
        .filter((entry) => !savedPath.split(":").includes(entry)),
      tools,
      selected,
      retired,
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]);
    expect(repaired.environment.CUSTOM_SETTING).toBe("keep");
    const findings: ServiceDefinitionDrift[] = [];
    auditGatewayInstallPreservation(saved, repairedPlan, "linux", findings);
    expect(findings).toEqual([]);
    auditGatewayInstallPreservation(
      saved,
      {
        ...repaired,
        environment: {
          ...repaired.environment,
          PATH: repaired.environment.PATH!.replace(tools + ":", ""),
        },
      },
      "linux",
      findings,
    );
    expect(findings).toEqual([
      expect.objectContaining({ key: "Environment.PATH", kind: "unknown-edit" }),
    ]);
    expect(roundTrip(await regenerate(repaired))).toEqual(repaired);

    const effectivePath = [tools, retired, selected].join(":");
    const originalArgv = process.argv;
    process.argv = [actualNode, entrypoint];
    try {
      const doctor = await buildExpectedGatewayServicePlan({
        cfg: params.config,
        command: {
          ...saved,
          environment: { ...saved.environment, PATH: effectivePath },
          managedDefinition: saved,
          managedOverrides: { environment: { keys: ["PATH"] } },
        },
        serviceInstallEnv: params.env,
        port: params.port,
        runtime: params.runtime,
        runtimePath: executable,
      });
      expect(doctor.environment.PATH).toBe(repaired.environment.PATH);
      expect(run(roundTrip(doctor), "node", ["-p", "process.execPath"])).toBe(executable);
    } finally {
      process.argv = originalArgv;
    }

    const originalOrder = [
      ...fresh.environment
        .PATH!.split(":")
        .filter((entry) => !savedPath.split(":").includes(entry)),
      ...savedPath.split(":"),
    ].join(":");
    const current = { ...saved, programArguments: repaired.programArguments };
    expect((await regenerate(current)).environment.PATH).toBe(originalOrder);
    const wrapped = { ...saved, environment: { ...saved.environment, OPENCLAW_WRAPPER: "1" } };
    expect((await regenerate(wrapped)).environment.PATH).toBe(originalOrder);
    const withAlias = {
      ...saved,
      environment: { ...saved.environment, PATH: [retiredAlias, savedPath].join(":") },
    };
    const aliasPath = (await regenerate(withAlias)).environment.PATH!.split(":");
    expect(
      aliasPath.filter((part) => [retiredAlias, retired, tools, selected].includes(part)),
    ).toEqual([retiredAlias, tools, selected, retired]);
  },
);
