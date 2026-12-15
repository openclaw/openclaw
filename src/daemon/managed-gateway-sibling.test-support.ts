import fs from "node:fs/promises";
import path from "node:path";
import { expect, vi } from "vitest";
import * as nativeExec from "../process/exec.js";
import { writeLauncher } from "../update/launcher.js";
import * as inspect from "./inspect.js";
import * as launchdExec from "./launchd-exec.js";
import { resolveLaunchAgentLabel } from "./launchd-label.js";
import { buildLaunchAgentPlist } from "./launchd-plist.js";
import { decodeLaunchAgentPlistFixture } from "./launchd-plist.test-support.js";
import { resolveLaunchAgentPlistPath } from "./launchd-service-files.js";
import * as service from "./service.js";

export async function mockSiblingSystemdGateway(params: { prefix: string; unitDir: string }) {
  await writeLauncher(params.prefix);
  const sibling = { live: true };
  const units: Record<string, { profile: string; entrypoint: string; live: () => boolean }> = {
    "openclaw-gateway.service": {
      profile: "default",
      entrypoint: path.join(params.prefix, "openclaw-launcher.mjs"),
      live: () => true,
    },
    "openclaw-gateway-sibling.service": {
      profile: "sibling",
      entrypoint: path.join(params.prefix, "openclaw", "dist", "index.js"),
      live: () => sibling.live,
    },
  };
  vi.spyOn(inspect, "listManagedOpenClawGatewayServices").mockResolvedValue({
    services: Object.keys(units).map((label) => ({
      platform: "linux" as const,
      label,
      detail: label,
      scope: "user" as const,
      sourcePath: path.join(params.unitDir, label),
    })),
    errors: [],
  });
  const read = service.readGatewayServiceState;
  vi.spyOn(service, "readGatewayServiceState").mockImplementation(async (gateway, input) => {
    const unitPath =
      input?.systemdReadTarget?.unitPath ?? path.join(params.unitDir, "openclaw-gateway.service");
    const unitName = path.basename(unitPath);
    const unit = units[unitName];
    if (!unit) {
      return await read(gateway, input);
    }
    const { profile, entrypoint, live } = unit;
    return {
      installed: true,
      loadState: { status: "loaded" },
      running: live(),
      env: input?.env ?? {},
      command: {
        programArguments: [process.execPath, entrypoint, "gateway"],
        environment: { OPENCLAW_PROFILE: profile },
        sourcePath: unitPath,
      },
      runtime: {
        status: live() ? "running" : "stopped",
        systemd: { scope: "user", unit: unitName, managerUid: process.getuid?.() ?? 1000 },
      },
    };
  });
  return sibling;
}

export async function mockSelectedLaunchAgent(params: {
  env: NodeJS.ProcessEnv;
  args: () => string[];
  loaded: () => boolean;
}) {
  const label = resolveLaunchAgentLabel(params.env);
  const plistPath = resolveLaunchAgentPlistPath(params.env);
  const writeDefinition = async (definitionLabel = label) => {
    await fs.mkdir(path.dirname(plistPath), { recursive: true });
    await fs.writeFile(
      plistPath,
      buildLaunchAgentPlist({
        label: definitionLabel,
        programArguments: params.args(),
        stdoutPath: path.join(params.env.HOME!, "gateway.log"),
        stderrPath: path.join(params.env.HOME!, "gateway.err"),
      }),
    );
  };
  await writeDefinition();
  const runExec = nativeExec.runExec;
  const decode = vi.spyOn(nativeExec, "runExec").mockImplementation(async (bin, args, options) => {
    if (bin !== "/usr/bin/plutil") {
      return runExec(bin, args, options);
    }
    if (typeof options !== "object" || options.input === undefined) {
      throw new Error("Fixture requires captured plist bytes");
    }
    return decodeLaunchAgentPlistFixture(options.input, args[1]);
  });
  const probe = vi.spyOn(launchdExec, "execLaunchctl").mockImplementation(async (args) => {
    expect(args[0]).toBe("print");
    const selected = args[1] === `gui/${process.getuid?.() ?? 501}/${label}`;
    return params.loaded() && selected
      ? {
          code: 0,
          stderr: "",
          termination: "exit",
          stdout: [
            `${args[1]} = {`,
            `\tpath = ${plistPath}`,
            `\tprogram = ${params.args()[0]}`,
            "\targuments = {",
            ...params.args().map((arg) => `\t\t${arg}`),
            "\t}",
            "\tstate = running",
            "\tpid = 101",
            "}",
          ].join("\n"),
        }
      : { code: 113, stdout: "", stderr: "Could not find service", termination: "exit" };
  });
  return { label, plistPath, writeDefinition, probe, decode };
}
