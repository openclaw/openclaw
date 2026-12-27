import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { TLSSocket } from "node:tls";
import { normalizeTlsFingerprint } from "../../packages/gateway-client/src/client-address-utils.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createNodeProxyAgent } from "../infra/net/node-proxy-agent.js";
import { registerManagedProxyGatewayLoopbackBypass } from "../infra/net/proxy/proxy-lifecycle.js";

const GATEWAY_HTTP_PROBE_MAX_RESPONSE_CHARS = 64 * 1024;
const directHttpAgent = new HttpAgent({ keepAlive: false });
const directHttpsAgent = new HttpsAgent({ keepAlive: false, maxCachedSessions: 0 });

type GatewayHttpProbeResponse = {
  statusCode: number;
  body: string;
  tlsFingerprint?: string;
};

export type ConfiguredGatewayLocalProbe = {
  requestHttp(params: {
    host: string;
    pathname: "/healthz" | "/readyz" | "/startupz";
    port: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<GatewayHttpProbeResponse | null>;
  resolveWebSocketTarget(
    port: number,
    signal?: AbortSignal,
  ): Promise<{
    url: string;
    tlsFingerprint?: string;
  } | null>;
};

function normalizeGatewayHttpProbeHost(host: string): string {
  return host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
}

async function requestGatewayLocalHttpProbe(params: {
  host: string;
  pathname: "/healthz" | "/readyz" | "/startupz";
  port: number;
  timeoutMs: number;
  tlsFingerprints?: readonly string[];
  signal?: AbortSignal;
}): Promise<GatewayHttpProbeResponse | null> {
  params.signal?.throwIfAborted();
  if (params.timeoutMs <= 0) {
    return null;
  }
  const response = await new Promise<GatewayHttpProbeResponse | null>((resolve) => {
    let settled = false;
    const finish = (result: GatewayHttpProbeResponse | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };
    const pins = params.tlsFingerprints?.map(normalizeTlsFingerprint);
    const host = normalizeGatewayHttpProbeHost(params.host);
    const protocol = pins ? "https" : "http";
    const authority = host.includes(":") ? `[${host}]` : host;
    const targetUrl = `${protocol}://${authority}:${params.port}${params.pathname}`;
    registerManagedProxyGatewayLoopbackBypass(targetUrl);
    const proxyAgent = createNodeProxyAgent({
      mode: "env",
      targetUrl,
      protocol,
      agentOptions: { keepAlive: false, maxCachedSessions: 0 },
    });
    const request = pins ? httpsRequest : httpRequest;
    const req = request(
      {
        hostname: host,
        port: params.port,
        path: params.pathname,
        method: "GET",
        agent: proxyAgent ?? (pins ? directHttpsAgent : directHttpAgent),
        ...(params.signal ? { signal: params.signal } : {}),
        ...(pins ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        let tlsFingerprint: string | undefined;
        if (pins) {
          tlsFingerprint =
            res.socket instanceof TLSSocket
              ? normalizeTlsFingerprint(res.socket.getPeerCertificate().fingerprint256 ?? "")
              : "";
          if (!tlsFingerprint || !pins.includes(tlsFingerprint)) {
            res.resume();
            finish(null);
            return;
          }
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (body.length + chunk.length > GATEWAY_HTTP_PROBE_MAX_RESPONSE_CHARS) {
            finish({
              statusCode: res.statusCode ?? 0,
              body: "",
              ...(tlsFingerprint ? { tlsFingerprint } : {}),
            });
            res.destroy();
            return;
          }
          body += chunk;
        });
        res.once("end", () => {
          finish({
            statusCode: res.statusCode ?? 0,
            body,
            ...(tlsFingerprint ? { tlsFingerprint } : {}),
          });
        });
        res.once("error", () => {
          finish(null);
        });
      },
    );
    const deadline = setTimeout(() => {
      req.destroy();
      finish(null);
    }, params.timeoutMs);
    req.once("error", () => {
      finish(null);
    });
    req.once("close", () => proxyAgent?.destroy());
    req.end();
  });
  params.signal?.throwIfAborted();
  return response;
}

export function createConfiguredGatewayLocalProbe(
  config: OpenClawConfig,
): ConfiguredGatewayLocalProbe {
  const tlsConfig = config.gateway?.tls;
  let inspection: Promise<string | undefined> | undefined;
  let verified: { fingerprint: string; endpoint: string } | undefined;
  const inspectCertificate = () =>
    (inspection ??= import("../infra/tls/gateway.js")
      .then(async ({ inspectGatewayTlsCertificate }) => {
        const certificate = await inspectGatewayTlsCertificate(tlsConfig);
        return certificate.ok ? certificate.value.fingerprintSha256 : undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        inspection = undefined;
      }));
  const requestHttp: ConfiguredGatewayLocalProbe["requestHttp"] = async (params) => {
    params.signal?.throwIfAborted();
    const endpoint = `${normalizeGatewayHttpProbeHost(params.host)}:${params.port}`;
    const previous = verified;
    let tlsFingerprints: string[] | undefined;
    if (tlsConfig?.enabled === true) {
      const candidate = await inspectCertificate();
      params.signal?.throwIfAborted();
      tlsFingerprints = [
        ...(candidate ? [candidate] : []),
        ...(previous?.endpoint === endpoint ? [previous.fingerprint] : []),
      ];
      if (tlsFingerprints.length === 0) {
        return null;
      }
    }
    const result = await requestGatewayLocalHttpProbe({ ...params, tlsFingerprints });
    if (result?.tlsFingerprint) {
      verified = { fingerprint: result.tlsFingerprint, endpoint };
    }
    return result;
  };
  return {
    requestHttp,
    async resolveWebSocketTarget(port, signal) {
      signal?.throwIfAborted();
      if (tlsConfig?.enabled !== true) {
        return { url: `ws://127.0.0.1:${port}` };
      }
      const response = await requestHttp({
        host: "127.0.0.1",
        port,
        pathname: "/healthz",
        timeoutMs: resolveTimeoutMs("gateway.local-http-probe.web-socket-target", 3_000),
        signal,
      });
      return response?.tlsFingerprint
        ? { url: `wss://127.0.0.1:${port}`, tlsFingerprint: response.tlsFingerprint }
        : null;
    },
  };
}
