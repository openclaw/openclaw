import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isValidProfileName } from "./cli/profile-name.js";
import { applyCliProfileEnv } from "./cli/profile.js";
import { parseGatewayPortEnvValue, resolveGatewayPort } from "./config/paths.js";
import { readActiveGatewayLockIdentity, readActiveGatewayLockPort } from "./infra/gateway-lock.js";
import { resolveRequiredHomeDir } from "./infra/home-dir.js";
import { isMainModule } from "./infra/is-main.js";
import { pinConfigDir } from "./utils.js";

const PROFILE_STATE_DIR_PREFIX = ".openclaw-";

async function selectLiveProfilePort(): Promise<number | undefined> {
  const containerMounts = await fs.readlink("/proc/self/ns/mnt");
  for (const name of await fs.readdir(resolveRequiredHomeDir())) {
    const profile = name.slice(PROFILE_STATE_DIR_PREFIX.length);
    if (!name.startsWith(PROFILE_STATE_DIR_PREFIX) || !isValidProfileName(profile)) {
      continue;
    }
    const env = { ...process.env };
    applyCliProfileEnv({ env, profile });
    const gateway = await readActiveGatewayLockIdentity({ env });
    const gatewayMounts =
      gateway && (await fs.readlink(`/proc/${gateway.pid}/ns/mnt`).catch(() => undefined));
    if (gatewayMounts === containerMounts) {
      applyCliProfileEnv({ profile });
      pinConfigDir();
      return gateway?.port;
    }
  }
  return undefined;
}

async function readLiveOrEnvPort(): Promise<number | null> {
  try {
    const activePort =
      (await readActiveGatewayLockPort({ env: process.env })) ?? (await selectLiveProfilePort());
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
