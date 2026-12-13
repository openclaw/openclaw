import { fileURLToPath } from "node:url";
import { parseGatewayPortEnvValue, resolveGatewayPort } from "./config/paths.js";
import { readActiveGatewayLockPort } from "./infra/gateway-lock.js";
import { isMainModule } from "./infra/is-main.js";

async function readLiveOrEnvPort(): Promise<number | null> {
  try {
    // The live lock records CLI --port and is authoritative. Config/env only cover startup
    // before the Gateway has acquired its lock or platforms where the owner cannot be verified.
    const activePort = await readActiveGatewayLockPort({ env: process.env });
    if (activePort !== undefined) {
      return activePort;
    }
  } catch {
    // A best-effort lock read must not hide a healthy Gateway on the configured port.
  }

  // The env override must survive a config that fails to load; resolving it only after
  // loading config would let a corrupt/unreadable config defeat the fallback entirely.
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
      } catch {
        // A TLS listener closes the plaintext connection. Only then pay for config on this path.
      }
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
