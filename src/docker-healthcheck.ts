import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isGatewayRunInvocationArgv } from "./cli/gateway-run-argv.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./cli/profile.js";
import { parseGatewayPortEnvValue, resolveGatewayPort } from "./config/paths.js";
import { readActiveGatewayLockPort } from "./infra/gateway-lock.js";
import { classifyOpenClawArgv, parseProcCmdline } from "./infra/gateway-process-argv.js";
import { isMainModule } from "./infra/is-main.js";
import { pinConfigDir } from "./utils.js";

async function applyContainerGatewayProfile() {
  const init = parseProcCmdline((await fs.readFile("/proc/1/cmdline")).toString());
  const entry = init.indexOf("/app/docker-entrypoint.mjs");
  if (
    entry < 0 ||
    (await fs.readlink("/proc/1/ns/mnt")) !== (await fs.readlink("/proc/self/ns/mnt"))
  ) {
    return;
  }
  const command = init.slice(entry + 1);
  const launch = classifyOpenClawArgv(command, { cwd: process.cwd() });
  if (launch.kind !== "openclaw" || launch.entryIndex === undefined) {
    return;
  }
  const parsed = parseCliProfileArgs(["node", ...command.slice(launch.entryIndex)]);
  if (parsed.ok && parsed.profile && isGatewayRunInvocationArgv(parsed.argv)) {
    applyCliProfileEnv({ profile: parsed.profile });
    pinConfigDir();
  }
}

async function readLiveOrEnvPort(): Promise<number | null> {
  try {
    const activePort = await readActiveGatewayLockPort({ env: process.env });
    if (activePort !== undefined) {
      return activePort;
    }
  } catch {}

  return parseGatewayPortEnvValue(process.env.OPENCLAW_GATEWAY_PORT);
}

async function probeHttp(port: number): Promise<boolean> {
  const response = await globalThis.fetch(`http://127.0.0.1:${port}/healthz`);
  return response.ok;
}

export async function probeDockerGatewayHealth(): Promise<boolean> {
  try {
    await applyContainerGatewayProfile().catch(() => undefined);
    const knownPort = await readLiveOrEnvPort();
    if (knownPort !== null) {
      try {
        return await probeHttp(knownPort);
      } catch {}
    }

    const { createConfigIO } = await import("./config/config.js");
    const config = await createConfigIO({
      pluginValidation: "skip",
      shellEnvFallback: "defer",
    }).loadConfigAsync();
    const port = knownPort ?? resolveGatewayPort(config, process.env);
    if (!config.gateway?.tls?.enabled) {
      return knownPort === null && (await probeHttp(port));
    }

    const { createConfiguredGatewayLocalProbe } = await import("./gateway/local-http-probe.js");
    const result = await createConfiguredGatewayLocalProbe(config).requestHttp({
      host: "127.0.0.1",
      port,
      pathname: "/healthz",
      timeoutMs: 3_000,
    });
    return result !== null && result.statusCode >= 200 && result.statusCode < 300;
  } catch {
    return false;
  }
}

if (
  isMainModule({
    currentFile: fileURLToPath(import.meta.url),
  })
) {
  void probeDockerGatewayHealth().then((healthy) => {
    process.exitCode = healthy ? 0 : 1;
  });
}
