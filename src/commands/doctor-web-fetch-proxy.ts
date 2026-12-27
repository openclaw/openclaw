import tls from "node:tls";
import { note } from "../../packages/terminal-core/src/note.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayService } from "../daemon/service.js";
import { hasEnvHttpProxyConfigured } from "../infra/net/proxy-env.js";
import { probeManagedProxyLoopback } from "../infra/net/proxy/proxy-validation.js";
import { shouldManageGatewayService } from "./doctor-service-repair-policy.js";

const DIRECT_PROBE_HOST = "docs.openclaw.ai";
const DIRECT_PROBE_PORT = 443;
const DIRECT_PROBE_TIMEOUT_MS = 3_000;
const HTTP_PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] as const;

type DirectConnectivity = "reachable" | "unreachable";

type ProxyEnvSource = {
  env: NodeJS.ProcessEnv;
  label: "doctor process" | "installed Gateway service";
};

export async function noteWebFetchProxyDiagnostic(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  if (params.cfg.gateway?.mode === "remote") {
    return;
  }
  const env = params.env ?? process.env;
  const loopbackReachable = await probeManagedProxyLoopback({
    config: params.cfg.proxy,
    env,
  }).catch(() => false);
  if (loopbackReachable === false) {
    const loopbackMode = params.cfg.proxy?.loopbackMode ?? env.OPENCLAW_PROXY_LOOPBACK_MODE;
    const repair =
      loopbackMode === "proxy" || loopbackMode === "block"
        ? [
            `- proxy.loopbackMode=${loopbackMode} prevents direct local routing. Restore it with:`,
            `  ${formatRecoveryCommand("openclaw config set proxy.loopbackMode gateway-only", env)}`,
          ]
        : [
            "- Temporarily disable managed routing to recover local connections:",
            `  ${formatRecoveryCommand("openclaw config set proxy.enabled false", env)}`,
            "- If external traffic requires a proxy, keep HTTP_PROXY/HTTPS_PROXY and set NO_PROXY=127.0.0.1,localhost,::1 in the Gateway service environment.",
          ];
    note(
      [
        "- Managed proxy routing (proxy.enabled) is active, but a request to this process's loopback listener failed. This can cause WebChat/Codex handshake errors or 502 responses.",
        `- Inspect the proxy configuration: ${formatRecoveryCommand("openclaw config get proxy", env)}`,
        ...repair,
        `- Apply the change: ${formatRecoveryCommand("openclaw gateway restart", env)}`,
      ].join("\n"),
      "Managed proxy loopback",
    );
    return;
  }
  if (
    params.cfg.tools?.web?.fetch?.enabled === false ||
    params.cfg.tools?.web?.fetch?.useTrustedEnvProxy === true
  ) {
    return;
  }

  const service = resolveGatewayService();
  const sources: ProxyEnvSource[] = [];
  if (hasEnvHttpProxyConfigured("https", env)) {
    sources.push({ env, label: "doctor process" });
  }
  if (await shouldManageGatewayService(env)) {
    const command = await service.readCommand(env).catch(() => null);
    const serviceEnv = command?.environment;
    if (serviceEnv && hasEnvHttpProxyConfigured("https", serviceEnv)) {
      sources.push({ env: serviceEnv, label: "installed Gateway service" });
    }
  }
  if (sources.length === 0) {
    return;
  }

  const directConnectivity = await new Promise<DirectConnectivity>((resolve) => {
    const socket = tls.connect({
      host: DIRECT_PROBE_HOST,
      port: DIRECT_PROBE_PORT,
      servername: DIRECT_PROBE_HOST,
      timeout: resolveTimeoutMs("commands.direct-probe", DIRECT_PROBE_TIMEOUT_MS),
    });
    const finish = (result: DirectConnectivity) => {
      socket.destroy();
      resolve(result);
    };
    socket.once("secureConnect", () => finish("reachable"));
    socket.once("timeout", () => finish("unreachable"));
    socket.once("error", () => finish("unreachable"));
  });
  const sourceLines = sources.map((source) => {
    const keys = HTTP_PROXY_ENV_KEYS.filter((key) => Boolean(source.env[key]?.trim()));
    return `- HTTP(S) proxy environment detected in the ${source.label}: ${keys.join(", ")}.`;
  });

  note(
    [
      ...sourceLines,
      "- web_fetch still uses direct connections because tools.web.fetch.useTrustedEnvProxy is not enabled.",
      `- Direct TLS connectivity to ${DIRECT_PROBE_HOST}:${DIRECT_PROBE_PORT} ${directConnectivity === "reachable" ? "succeeded" : "failed"}.`,
      "- If direct web_fetch requests time out and the proxy is operator-controlled, enable the explicit opt-in:",
      `  ${formatRecoveryCommand("openclaw config set tools.web.fetch.useTrustedEnvProxy true", env)}`,
      "- Keep the opt-in disabled for untrusted proxies; enabling it lets the proxy resolve DNS after OpenClaw's hostname checks.",
    ].join("\n"),
    "Web fetch proxy",
  );
}
