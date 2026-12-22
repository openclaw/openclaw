import fs from "node:fs/promises";
import path from "node:path";
import { captureOutput } from "./systemd-files.test-support.js";
import { resolveSystemdUnitPath } from "./systemd-service-files.js";
import { stageSystemdService, installSystemdService } from "./systemd.js";
type ServiceArgs = Parameters<typeof stageSystemdService>[0];
type ServiceOverrides = Omit<
  ServiceArgs,
  "env" | "stdout" | "programArguments" | "workingDirectory"
>;

export function serviceArgs(
  env: ServiceArgs["env"],
  kind: "gateway" | "node",
  overrides: ServiceOverrides = {},
): ServiceArgs {
  return {
    env,
    stdout: captureOutput().stdout,
    programArguments: ["/usr/bin/openclaw", kind, "run"],
    workingDirectory: "/tmp",
    ...(kind === "node" ? { environment: { OPENCLAW_SYSTEMD_UNIT: "openclaw-node" } } : {}),
    ...overrides,
  };
}

export async function createSystemdFixture(
  home: string,
  queueUserCommands: (...commands: string[][]) => void,
  kind: "gateway" | "node" | "user",
) {
  const stateDir = path.join(home, ".openclaw");
  const env: Record<string, string> = { HOME: home };
  if (kind !== "user") {
    env.OPENCLAW_STATE_DIR = stateDir;
    env.OPENCLAW_SYSTEMD_UNIT = kind === "node" ? "openclaw-node" : "openclaw-gateway-stage-test";
  }
  if (kind === "node") {
    env.OPENCLAW_SERVICE_KIND = kind;
  }
  const unitPath = resolveSystemdUnitPath(env);
  if (kind === "user") {
    await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o755 });
  } else {
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  }
  return {
    env,
    stateDir,
    unitPath,
    envFilePath: path.join(stateDir, "gateway.systemd.env"),
    nodeEnvFilePath: path.join(stateDir, "node.systemd.env"),
    stage: (overrides: ServiceOverrides) => {
      queueUserCommands(["status"], ["daemon-reload"]);
      return stageSystemdService(serviceArgs(env, kind === "node" ? kind : "gateway", overrides));
    },
    install: (overrides: ServiceOverrides = {}) =>
      installSystemdService(serviceArgs(env, kind === "node" ? kind : "gateway", overrides)),
  };
}
