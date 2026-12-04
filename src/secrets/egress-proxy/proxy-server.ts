import { randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import fs from "node:fs";
import type { ServerResponse, IncomingHttpHeaders, IncomingMessage } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import net, { type Socket } from "node:net";
import path from "node:path";
import { Readable, type Duplex, type Writable } from "node:stream";
import { createSecureContext, createServer as createTlsServer, getCACertificates } from "node:tls";
import { URL } from "node:url";
import {
  createNodeProxyAgent,
  resolveEnvNodeProxyUrlForTarget,
} from "../../infra/net/node-proxy-agent.js";
import { resolveActiveManagedProxyTlsOptions } from "../../infra/net/proxy/active-managed-proxy-tls.js";
import { loadProxyline } from "../../infra/net/proxyline-runtime.js";
import { normalizeExactAllowedHost as normalizeHostname } from "../exact-hostname.js";
import {
  containsSecretSentinel,
  resolveSecretSentinel,
  SECRET_SENTINEL_PATTERN,
} from "../sentinel.js";
import {
  createSecretEgressCertificates,
  SecretEgressCertificateError,
  type SecretEgressCertificateStatus,
  type SecretEgressTlsContext,
} from "./certificates.js";
import {
  connectTargetOrigin,
  isLiteralLoopbackHost,
  startsWithTlsHandshake,
} from "./connect-tunnel.js";
import { createSecretEgressProxyEnvironment } from "./environment.js";
import {
  createRequestServer,
  createSecretEgressBodyBudget,
  forwardSecretEgressRequest,
  REFUSAL_BODY,
  sendHttpRefusal,
  type RequestHandler,
  type UpgradeRequest,
} from "./proxy-forward.js";
import {
  SecretEgressSubstitutionError,
  type SecretEgressRefusalReason,
} from "./stream-substitution.js";

const PROXY_AUTH_USERNAME = "openclaw";
const PROXY_AUTH_REALM = "OpenClaw secret egress";

export type SecretEgressProxyAuditEvent = {
  kind: "forwarded" | "refused";
  host: string;
  substituted: boolean;
  reason?: SecretEgressRefusalReason | "bypass" | "certificate-error";
};

export type SecretEgressSentinelBinding = Readonly<{
  name: string;
  sentinel: string;
  allowedHosts: readonly string[];
}>;

/** A different credential namespace, scoped to one authenticated job bridge. */
export type ModelJobGrant = Readonly<{
  claimUrl: string;
  origin: string;
  expiresAt: number;
  bearer: string;
  /** Only the owning host Worker can open this. It never crosses the bridge. */
  upstreamSentinel: string;
}>;

export type SecretEgressProcessGrant = {
  env: Record<string, string>;
  revoke: () => void;
};

export type SecretEgressProxyHandle = {
  caCertPath: string;
  proxyOrigin: string;
  getCertificateStatus: () => SecretEgressCertificateStatus;
  registerProcess: (
    bindings?: readonly SecretEgressSentinelBinding[],
    isActive?: () => boolean,
    modelJob?: ModelJobGrant,
  ) => SecretEgressProcessGrant;
  stop: () => Promise<void>;
};

type ConnectTarget = { hostname: string; port: number };
type RegisteredProcess = {
  modelJob?: ModelJobGrant;
  claimed: boolean;
  sentinelBindings: Map<string, { allowedHosts: Set<string>; name: string }>;
  token: Buffer;
  isActive: () => boolean;
  resolveSentinel: (sentinel: string) => string | undefined;
  resources: Set<Readable | Writable>;
  tlsServers: Map<string, SecretEgressTlsContext>;
  upstreamTlsAgent: HttpsAgent;
  upstreamHttpAgent: HttpsAgent | undefined;
};

function parseConnectTarget(rawTarget: string | undefined): ConnectTarget {
  const raw = rawTarget?.trim();
  if (!raw || /[\r\n]/u.test(raw)) {
    throw new Error("Invalid CONNECT target");
  }
  const target = new URL(`https://${raw}`);
  if (
    target.pathname !== "/" ||
    target.search ||
    target.hash ||
    target.username ||
    target.password
  ) {
    throw new Error("Invalid CONNECT target");
  }
  const port = target.port ? Number(target.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Invalid CONNECT target port");
  }
  return { hostname: normalizeHostname(target.hostname), port };
}

function parseBasicProxyToken(header: string | string[] | undefined): Buffer | undefined {
  if (typeof header !== "string") {
    return undefined;
  }
  const match = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/iu.exec(header.trim());
  if (!match?.[1]) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return undefined;
  }
  const colon = decoded.indexOf(":");
  if (colon === -1 || decoded.slice(0, colon) !== PROXY_AUTH_USERNAME) {
    return undefined;
  }
  const token = decoded.slice(colon + 1);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) {
    return undefined;
  }
  const bytes = Buffer.from(token, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === token ? bytes : undefined;
}

function sendProxyAuthRequired(socket: Duplex): void {
  socket.end(
    `HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="${PROXY_AUTH_REALM}"\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(REFUSAL_BODY)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${REFUSAL_BODY}`,
  );
}

function resolveRegisteredSentinel(params: {
  sentinel: string;
  host: string;
  registered: RegisteredProcess;
}): string | undefined {
  if (!params.registered.isActive()) {
    return undefined;
  }
  const binding = params.registered.sentinelBindings.get(params.sentinel);
  if (!binding) {
    return undefined;
  }
  if (!binding.allowedHosts.has(params.host)) {
    throw new SecretEgressSubstitutionError("destination-not-allowed", {
      host: params.host,
      secretName: binding.name,
    });
  }
  return params.registered.resolveSentinel(params.sentinel);
}

function substituteRequest(params: {
  target: URL;
  headers: IncomingHttpHeaders;
  resolveSentinel: (sentinel: string) => string | undefined;
}): { target: URL; headers: IncomingHttpHeaders; substituted: boolean } {
  let substituted = false;
  const swap = (value: string, urlMode = false) => {
    if (!containsSecretSentinel(value)) {
      return value;
    }
    const swapped = value.replace(new RegExp(SECRET_SENTINEL_PATTERN.source, "g"), (sentinel) => {
      const resolved = params.resolveSentinel(sentinel);
      if (resolved === undefined) {
        return sentinel;
      }
      substituted = true;
      return urlMode ? encodeURIComponent(resolved) : resolved;
    });
    if (containsSecretSentinel(swapped)) {
      throw new SecretEgressSubstitutionError("unresolved-sentinel");
    }
    return swapped;
  };
  const target = new URL(swap(params.target.toString(), true));
  const swapHeader = (name: string, value: string) => {
    if (name !== "authorization" || !/^Basic(?:\s|$)/iu.test(value)) {
      return swap(value);
    }
    const basic = /^(Basic)\s+([A-Za-z0-9+/]+={0,2})$/iu.exec(value);
    if (!basic?.[2]) {
      if (containsSecretSentinel(value)) {
        throw new SecretEgressSubstitutionError("unresolved-sentinel");
      }
      return value;
    }
    const bytes = Buffer.from(basic[2], "base64");
    const credentials = bytes.toString("utf8");
    if (!containsSecretSentinel(credentials)) {
      return value;
    }
    // Buffer's decoder is permissive. Accept only canonical UTF-8 credentials.
    const canonical = bytes.toString("base64");
    if (
      (basic[2].includes("=") ? canonical : canonical.replace(/[=]+$/u, "")) !== basic[2] ||
      !Buffer.from(credentials, "utf8").equals(bytes) ||
      !credentials.includes(":") ||
      // oxlint-disable-next-line no-control-regex -- Basic credentials prohibit C0 controls and DEL.
      /[\u0000-\u001f\u007f]/u.test(credentials)
    ) {
      throw new SecretEgressSubstitutionError("unresolved-sentinel");
    }
    return `${basic[1]} ${Buffer.from(swap(credentials), "utf8").toString("base64")}`;
  };
  const output: IncomingHttpHeaders = {};
  for (const [name, rawValue] of Object.entries(params.headers)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "proxy-authorization" || lowerName === "proxy-connection") {
      continue;
    }
    if (Array.isArray(rawValue)) {
      output[name] = rawValue.map((value) => swapHeader(lowerName, value));
    } else if (rawValue !== undefined) {
      output[name] = swapHeader(lowerName, rawValue);
    }
  }
  output.host = target.host;
  return { target, headers: output, substituted };
}

/** Starts one authenticated, loopback-only substitution proxy. */
export async function startSecretEgressProxyServer(params: {
  caDir: string;
  allowedHosts?: readonly string[];
  bypassHosts?: readonly string[];
  onAudit: (event: SecretEgressProxyAuditEvent) => void;
  resolveSentinel?: (sentinel: string) => string | undefined;
}): Promise<SecretEgressProxyHandle> {
  const certificates = await createSecretEgressCertificates(params.caDir);
  const { caPem } = certificates;
  // Adopt the released emSign ECC G3 root removal for PEM consumers too:
  // https://github.com/rustls/webpki-roots/releases/tag/v%2F1.0.10
  // Runtime verifier blocks do not survive exporting the effective CA set.
  // OpenSSL-CA mode omits its store from "default"; retain our bundled trust
  // baseline while adding configured extra/system CAs when Node exports them.
  const trustedCertificates = [
    caPem,
    ...[...new Set([...getCACertificates("bundled"), ...getCACertificates("default")])].filter(
      (pem) =>
        new X509Certificate(pem).fingerprint256 !==
        "86:A1:EC:BA:08:9C:4A:8D:3B:BE:27:34:C6:12:BA:34:1D:81:3E:04:3C:F9:E8:A8:62:CD:5C:57:A3:6B:BE:6B",
    ),
  ];
  const trustBundlePath = path.join(params.caDir, "trust-bundle.pem");
  fs.writeFileSync(trustBundlePath, trustedCertificates.join("\n"), { mode: 0o644 });
  // The CA set is immutable for this proxy lifetime. A new proxy owns new trust;
  // leaf renewal does not change it. Share only parsed CAs across process grants.
  const upstreamTlsOptions = {
    secureContext: createSecureContext({ ca: trustedCertificates }),
    keepAlive: true,
    maxSockets: 64,
    maxTotalSockets: 64,
    maxFreeSockets: 4,
    timeout: 30_000,
  };
  const bypassHosts = new Set((params.bypassHosts ?? []).map(normalizeHostname));
  const allowedHosts =
    params.allowedHosts === undefined
      ? undefined
      : new Set(params.allowedHosts.map(normalizeHostname));
  const registrations = new Set<RegisteredProcess>();
  const acquireBody = createSecretEgressBodyBudget();
  const sockets = new Set<Socket>();
  let stopped = false;
  let stopPromise: Promise<void> | undefined;

  const ownResource = <T extends Readable | Writable>(
    registered: RegisteredProcess,
    resource: T,
  ): T => {
    if (!registered.resources.has(resource)) {
      registered.resources.add(resource);
      resource.once("close", () => registered.resources.delete(resource));
      const wasFlowing = resource instanceof Readable && resource.readableFlowing === true;
      // A shared revocation can precede its cleanup message. Fence every stream
      // before its pipe listeners hand another chunk to HTTP, TLS, or a tunnel.
      resource.prependListener("data", () => {
        if (!registered.isActive()) {
          revokeRegistration(registered);
        }
      });
      // Installing a guard must not drain queued WebSocket frames before pipe().
      if (resource instanceof Readable && !wasFlowing) {
        resource.pause();
      }
      // Revocation aborts HTTP/TLS streams as well as raw sockets. Their expected
      // reset errors must stay local instead of becoming uncaught Gateway errors.
      resource.on("error", () => resource.destroy());
    }
    if (!registered.isActive()) {
      resource.destroy();
    }
    return resource;
  };
  const revokeRegistration = (registered: RegisteredProcess) => {
    registrations.delete(registered);
    registered.sentinelBindings.clear();
    registered.upstreamTlsAgent.destroy();
    registered.upstreamHttpAgent?.destroy();
    for (const resource of registered.resources) {
      resource.destroy();
    }
    registered.resources.clear();
    for (const server of registered.tlsServers.values()) {
      server.close();
    }
    registered.tlsServers.clear();
  };

  const audit = (event: SecretEgressProxyAuditEvent) => params.onAudit(event);
  const auditUnsubstitutedRequest = (
    host: string,
    reason: NonNullable<SecretEgressProxyAuditEvent["reason"]>,
    kind: SecretEgressProxyAuditEvent["kind"] = "refused",
  ) => audit({ kind, host, substituted: false, reason });
  const hostAllowed = (host: string, registered: RegisteredProcess): boolean => {
    if (allowedHosts === undefined || allowedHosts.has(host) || bypassHosts.has(host)) {
      return true;
    }
    for (const binding of registered.sentinelBindings.values()) {
      if (binding.allowedHosts.has(host)) {
        return true;
      }
    }
    return false;
  };
  const hostNotAllowedBody = (host: string): string =>
    `Host "${host}" is not in the secret egress proxy traffic allowlist. Add it to secrets.egressProxy.allowedHosts or bind a store secret to it with: openclaw secrets store set <NAME> --allow-host ${host}, then restart the Gateway.\n`;
  const authorize = (
    headers: IncomingHttpHeaders,
  ): RegisteredProcess | Exclude<SecretEgressRefusalReason, "destination-not-allowed"> => {
    const rawHeader = headers["proxy-authorization"];
    if (rawHeader === undefined) {
      return "missing-proxy-auth";
    }
    const candidate = parseBasicProxyToken(rawHeader);
    if (!candidate) {
      return "invalid-proxy-auth";
    }
    for (const registered of registrations.values()) {
      if (registered.isActive() && timingSafeEqual(candidate, registered.token)) {
        return registered;
      }
    }
    return "invalid-proxy-auth";
  };

  const parseRequestTarget = (
    request: IncomingMessage,
    response: ServerResponse,
    base?: URL,
  ): { target: URL; host: string } | undefined => {
    try {
      const target = new URL(request.url ?? "/", base);
      // Absolute and network-path targets must not escape a CONNECT origin,
      // including from a cleartext tunnel into HTTPS secret substitution.
      if (base && target.origin !== base.origin) {
        throw new Error("Request target differs from CONNECT origin");
      }
      return { target, host: normalizeHostname(target.hostname) };
    } catch {
      // URL accepts hostnames our exact-host policy rejects. Both checks must
      // stay inside refusal handling for direct requests and decrypted tunnels.
      auditUnsubstitutedRequest("unknown", "upstream-error");
      sendHttpRefusal(response, 400);
      request.resume();
      return undefined;
    }
  };

  const forwardRequest = (forward: {
    request: IncomingMessage;
    response: ServerResponse;
    target: URL;
    host: string;
    registered: RegisteredProcess;
    upgrade?: UpgradeRequest;
    allowLoopbackHttp?: boolean;
    fromTlsTunnel?: boolean;
  }) => {
    ownResource(forward.registered, forward.request);
    ownResource(forward.registered, forward.response);
    if (forward.upgrade) {
      ownResource(forward.registered, forward.upgrade.stream);
    }
    if (!forward.registered.isActive()) {
      return;
    }
    if (
      forward.upgrade &&
      (forward.request.method !== "GET" ||
        forward.request.headers.upgrade?.toLowerCase() !== "websocket")
    ) {
      sendHttpRefusal(forward.response, 400);
      return;
    }
    const { host } = forward;
    const job = forward.registered.modelJob;
    if (job) {
      const deny = () => {
        sendHttpRefusal(forward.response, 403);
        forward.request.resume();
      };
      if (!forward.fromTlsTunnel || forward.target.origin !== job.origin) {
        return deny();
      }
      if (forward.target.href === job.claimUrl) {
        // Only the authenticated host side of the current exclusive lease bridge
        // reaches this registration. The uploaded script carries a locator, not a key.
        if (forward.request.method !== "POST" || forward.upgrade || forward.registered.claimed) {
          return deny();
        }
        forward.registered.claimed = true;
        forward.response.writeHead(200, {
          "cache-control": "no-store",
          "content-type": "text/plain",
          "content-length": Buffer.byteLength(job.bearer),
        });
        forward.response.end(job.bearer);
        return;
      }
      if (
        !forward.registered.claimed ||
        forward.request.headers.authorization !== `Bearer ${job.bearer}`
      ) {
        return deny();
      }
    }
    const loopbackHttp =
      forward.allowLoopbackHttp &&
      forward.target.protocol === "http:" &&
      isLiteralLoopbackHost(host);
    if (forward.target.protocol !== "https:" && !loopbackHttp) {
      auditUnsubstitutedRequest(host, "non-https-request");
      sendHttpRefusal(forward.response);
      forward.request.resume();
      return;
    }
    if (!hostAllowed(host, forward.registered)) {
      auditUnsubstitutedRequest(host, "host-not-allowed");
      sendHttpRefusal(forward.response, 403, hostNotAllowedBody(host));
      forward.request.resume();
      return;
    }

    const resolveSentinel = (sentinel: string) => {
      if (loopbackHttp) {
        const error = new SecretEgressSubstitutionError("non-https-request");
        error.message = REFUSAL_BODY.trimEnd();
        throw error;
      }
      return resolveRegisteredSentinel({ sentinel, host, registered: forward.registered });
    };
    forwardSecretEgressRequest({
      request: forward.request,
      response: forward.response,
      upgrade: forward.upgrade,
      host,
      acquireBody,
      prepareRequest: () => {
        if (!hostAllowed(host, forward.registered)) {
          const error = new SecretEgressSubstitutionError("host-not-allowed");
          error.message = hostNotAllowedBody(host).trimEnd();
          throw error;
        }
        const prepared = substituteRequest({
          target: forward.target,
          headers: forward.request.headers,
          resolveSentinel,
        });
        if (job) {
          const key = forward.registered.resolveSentinel(job.upstreamSentinel);
          if (!key || containsSecretSentinel(key)) {
            throw new SecretEgressSubstitutionError("unresolved-sentinel");
          }
          prepared.headers.authorization = `Bearer ${key}`;
          prepared.substituted = true;
        }
        return prepared;
      },
      upstreamTlsAgent: forward.registered.upstreamTlsAgent,
      upstreamHttpAgent: forward.registered.upstreamHttpAgent,
      isActive: forward.registered.isActive,
      ownResource: (resource) => ownResource(forward.registered, resource),
      releaseResponse: () => {
        forward.registered.resources.delete(forward.response);
      },
      resolveSentinel,
      audit,
    });
  };

  // Requests inside a CONNECT tunnel carry origin-form URLs: the tunnel target is
  // the destination, never the Host header.
  const tunnelRequestHandler = (
    scheme: "http" | "https",
    target: ConnectTarget,
    registered: RegisteredProcess,
  ): RequestHandler => {
    const origin = new URL(connectTargetOrigin(scheme, target));
    return (request, response, upgrade) => {
      const parsed = parseRequestTarget(request, response, origin);
      if (parsed) {
        forwardRequest({
          request,
          response,
          ...parsed,
          registered,
          upgrade,
          allowLoopbackHttp: scheme === "http" && !upgrade,
          fromTlsTunnel: scheme === "https",
        });
      }
    };
  };

  const tlsServerFor = (target: ConnectTarget, registered: RegisteredProcess) => {
    const key = `${target.hostname}:${target.port}`;
    let context = registered.tlsServers.get(key);
    if (!context) {
      context = certificates.createContext({
        hostname: target.hostname,
        isActive: registered.isActive,
        createServer: (leaf) => {
          const httpServer = createRequestServer(tunnelRequestHandler("https", target, registered));
          const tlsServer = createTlsServer(leaf).on("secureConnection", (socket) => {
            ownResource(registered, socket);
            httpServer.emit("connection", socket);
            // The HTTP parser now owns the guarded stream; release the handoff pause.
            socket.resume();
          });
          tlsServer.on("tlsClientError", (_error, socket) => socket.destroy());
          return {
            // oxlint-disable-next-line no-warning-comments -- remove after the upstream Bun HTTPS fix ships.
            // TODO(bun): Remove the split TLS/HTTP endpoint once Bun ships
            // https://github.com/oven-sh/bun/pull/42594.
            acceptConnection: (socket) => tlsServer.emit("connection", socket),
            close: () => {
              tlsServer.close();
              httpServer.close();
            },
            setSecureContext: (options) => tlsServer.setSecureContext(options),
          };
        },
      });
      registered.tlsServers.set(key, context);
    }
    return context.get();
  };

  const handleProxyRequest: RequestHandler = (request, response, upgrade) => {
    const parsed = parseRequestTarget(request, response);
    if (!parsed) {
      return;
    }
    const { host } = parsed;
    const authorization = authorize(request.headers);
    if (typeof authorization === "string") {
      auditUnsubstitutedRequest(host, authorization);
      response.writeHead(407, {
        "Proxy-Authenticate": `Basic realm="${PROXY_AUTH_REALM}"`,
        Connection: "close",
        "Content-Length": Buffer.byteLength(REFUSAL_BODY),
        "Content-Type": "text/plain; charset=utf-8",
      });
      response.end(REFUSAL_BODY);
      request.resume();
      return;
    }
    forwardRequest({
      request,
      response,
      ...parsed,
      registered: authorization,
      upgrade,
      allowLoopbackHttp: !upgrade,
    });
  };
  const proxy = createRequestServer(handleProxyRequest);

  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // The proxy runs inside the Gateway process, so an unhandled socket 'error' would
    // take the Gateway down. Clients legitimately reset refused tunnels (curl does this
    // after a 407), so peer resets are expected and must stay local to the socket.
    socket.on("error", () => {
      socket.destroy();
    });
  });
  proxy.on("connect", (request, clientSocket, head) => {
    void (async () => {
      let target: ConnectTarget;
      try {
        target = parseConnectTarget(request.url);
      } catch {
        auditUnsubstitutedRequest("unknown", "upstream-error");
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      const authorization = authorize(request.headers);
      if (typeof authorization === "string") {
        auditUnsubstitutedRequest(target.hostname, authorization);
        sendProxyAuthRequired(clientSocket);
        return;
      }
      ownResource(authorization, clientSocket);
      if (!authorization.isActive() || clientSocket.destroyed) {
        return;
      }
      if (
        authorization.modelJob &&
        new URL(connectTargetOrigin("https", target)).origin !== authorization.modelJob.origin
      ) {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      if (!authorization.modelJob && bypassHosts.has(target.hostname)) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        clientSocket.once("close", abort);
        try {
          const proxyUrl = resolveEnvNodeProxyUrlForTarget(connectTargetOrigin("https", target));
          const upstream = ownResource(
            authorization,
            proxyUrl
              ? await loadProxyline().openProxyConnectTunnel({
                  proxyUrl,
                  proxyTls: resolveActiveManagedProxyTlsOptions({ proxyUrl: proxyUrl.href }),
                  targetHost: target.hostname,
                  targetPort: target.port,
                  signal: controller.signal,
                })
              : net.connect(target.port, target.hostname),
          );
          const connected = () => {
            if (!authorization.isActive() || clientSocket.destroyed) {
              upstream.destroy();
              return;
            }
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0) {
              upstream.write(head);
            }
            clientSocket.pipe(upstream).pipe(clientSocket);
            auditUnsubstitutedRequest(target.hostname, "bypass", "forwarded");
          };
          clientSocket.once("close", () => upstream.destroy());
          upstream.once("close", () => clientSocket.destroy());
          upstream.once("error", () => clientSocket.destroy());
          if (proxyUrl) {
            connected();
          } else {
            upstream.once("connect", connected);
          }
        } catch {
          if (authorization.isActive() && !clientSocket.destroyed) {
            auditUnsubstitutedRequest(target.hostname, "upstream-error");
            clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          }
        } finally {
          clientSocket.off("close", abort);
        }
        return;
      }
      if (!hostAllowed(target.hostname, authorization)) {
        const body = hostNotAllowedBody(target.hostname);
        auditUnsubstitutedRequest(target.hostname, "host-not-allowed");
        clientSocket.end(
          `HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`,
        );
        return;
      }
      try {
        const tlsServer = await tlsServerFor(target, authorization);
        if (!tlsServer || !authorization.isActive() || clientSocket.destroyed) {
          clientSocket.destroy();
          return;
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          clientSocket.unshift(head);
        }
        const tls =
          !isLiteralLoopbackHost(target.hostname) || (await startsWithTlsHandshake(clientSocket));
        // Sniffing awaits client bytes; authority can end before either handoff.
        // An empty read means EOF, not plaintext: HTTP cannot adopt an ended peer.
        if (tls === null || !authorization.isActive() || clientSocket.destroyed) {
          clientSocket.destroy();
          return;
        }
        if (!tls) {
          createRequestServer(tunnelRequestHandler("http", target, authorization)).emit(
            "connection",
            clientSocket,
          );
          clientSocket.resume();
        } else {
          tlsServer.acceptConnection(clientSocket);
        }
      } catch (error) {
        if (!authorization.isActive() || clientSocket.destroyed) {
          return;
        }
        auditUnsubstitutedRequest(target.hostname, "certificate-error");
        const body = `${error instanceof SecretEgressCertificateError ? error.message : "Secret egress TLS certificate unavailable. Check Gateway logs, then retry."}\n`;
        clientSocket.end(
          `HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      proxy.off("error", reject);
      resolve();
    });
  });
  const address = proxy.address();
  if (!address || typeof address === "string") {
    throw new Error("Secret egress proxy failed to bind loopback");
  }
  const proxyOrigin = `http://127.0.0.1:${address.port}`;
  return {
    caCertPath: certificates.caCertPath,
    proxyOrigin,
    getCertificateStatus: certificates.getStatus,
    registerProcess: (bindings, isActive, modelJob) => {
      if (stopped) {
        throw new Error("Secret egress proxy has stopped");
      }
      const registered: RegisteredProcess = {
        modelJob,
        claimed: false,
        sentinelBindings: new Map(
          (bindings ?? []).map((binding) => [
            binding.sentinel,
            {
              allowedHosts: new Set(binding.allowedHosts.map(normalizeHostname)),
              name: binding.name,
            },
          ]),
        ),
        token: randomBytes(32),
        isActive: () =>
          !stopped &&
          registrations.has(registered) &&
          (isActive?.() ?? true) &&
          (!modelJob || Date.now() < modelJob.expiresAt),
        resolveSentinel: params.resolveSentinel ?? resolveSecretSentinel,
        resources: new Set(),
        tlsServers: new Map(),
        // Node pools by origin. Grant ownership keeps connections and TLS sessions
        // isolated and lets revocation destroy idle sockets as well as live work.
        upstreamTlsAgent:
          createNodeProxyAgent({
            mode: "env",
            protocol: "https",
            agentOptions: upstreamTlsOptions,
          }) ?? new HttpsAgent(upstreamTlsOptions),
        upstreamHttpAgent: createNodeProxyAgent({ mode: "env", protocol: "http" }),
      };
      registrations.add(registered);
      // Basic is deliberately used because curl and Go net/http derive it from
      // proxy-URL credentials. Base64 is acceptable here: loopback is the only
      // listener, the token is process-scoped, and a process that can read it from
      // this env can already read the sentinels that authorize substitution.
      const token = registered.token.toString("base64url");
      const proxyUrl = `http://${PROXY_AUTH_USERNAME}:${token}@127.0.0.1:${address.port}`;
      return {
        env: createSecretEgressProxyEnvironment(proxyUrl, trustBundlePath),
        revoke: () => revokeRegistration(registered),
      };
    },
    stop: () => {
      if (stopPromise) {
        return stopPromise;
      }
      stopped = true;
      for (const registered of registrations.values()) {
        revokeRegistration(registered);
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      // The runtime removes the CA directory after stop; let already-started
      // leaf jobs finish without ever admitting their revoked connections.
      stopPromise = Promise.all([
        new Promise<void>((resolve) => {
          proxy.close(() => resolve());
        }),
        certificates.close(),
      ]).then(() => {});
      return stopPromise;
    },
  };
}
