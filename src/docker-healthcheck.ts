import { request as httpsRequest } from "node:https";
import { fileURLToPath } from "node:url";
import { parseGatewayPortEnvValue, resolveGatewayPort } from "./config/paths.js";
import { readActiveGatewayLockPort } from "./infra/gateway-lock.js";
import { isMainModule } from "./infra/is-main.js";

async function resolveDockerHealthcheckPort(): Promise<number> {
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
  const envPort = parseGatewayPortEnvValue(process.env.OPENCLAW_GATEWAY_PORT);
  if (envPort !== null) {
    return envPort;
  }

  const { createConfigIO } = await import("./config/config.js");
  const config = await createConfigIO({
    pluginValidation: "skip",
    shellEnvFallback: "defer",
  }).loadConfigAsync();
  return resolveGatewayPort(config, process.env);
}

/**
 * Probe the loopback `/healthz` endpoint of a Gateway serving native TLS.
 *
 * Native Gateway TLS accepts both automatically generated self-signed certificates and
 * operator-provided ones, and neither is guaranteed to chain to a trusted root or to cover
 * 127.0.0.1. Certificate verification is therefore skipped for this loopback-only liveness
 * probe; the answer still has to be a successful HTTP status served by the Gateway itself.
 */
function probeLoopbackTlsHealthz(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const request = httpsRequest(
      { host: "127.0.0.1", port, path: "/healthz", method: "GET", rejectUnauthorized: false },
      (response) => {
        response.resume();
        const status = response.statusCode ?? 0;
        resolve(status >= 200 && status <= 299);
      },
    );
    request.once("error", () => resolve(false));
    request.end();
  });
}

export async function probeDockerGatewayHealth(): Promise<boolean> {
  try {
    const port = await resolveDockerHealthcheckPort();
    try {
      const response = await globalThis.fetch(`http://127.0.0.1:${port}/healthz`);
      return response.ok;
    } catch {
      // Enabling gateway.tls turns the same port into an HTTPS listener, which closes a plain
      // HTTP request instead of answering it. Retry over TLS so a healthy Gateway is not
      // reported unhealthy only because it negotiated a secure transport. A reachable listener
      // that answered unsuccessfully keeps its verdict and is not retried.
      return probeLoopbackTlsHealthz(port);
    }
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
