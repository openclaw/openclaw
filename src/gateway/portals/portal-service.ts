import { randomBytes } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import type { TlsOptions } from "node:tls";
import type {
  ClosedPermanentPortal,
  PortalOpenResult,
  PortalSummary,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  isValidPortalIngressDomain,
  portalIngressConflictsWithOrigin,
} from "../../config/gateway-portal-ingress.js";
import type {
  GatewayPortalIngressConfig,
  GatewayPortalPermanentConfig,
} from "../../config/types.gateway.js";
import { resolveAdvertisedLanHostCore } from "../../infra/advertised-lan-host.js";
import { sha256HexPrefixCore } from "../../infra/crypto-digest.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { closeHttpServers } from "../../infra/http-server-lifecycle.js";
import { claimTailscaleServePort, type TailscaleRouteClaim } from "../../infra/tailscale.js";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import { rejectWebSocketUpgrade } from "../../shared/websocket-upgrade-reject.js";
import { isLoopbackHost } from "../net.js";
import { listenGatewayHttpServer } from "../server/http-listen.js";
import { getTailscalePublishedOrigin } from "../tailscale-published-origin.js";
import {
  handlePortalProxyRequest,
  handlePortalProxyUpgrade,
  type PortalTarget,
} from "./portal-http-proxy.js";
import {
  closedPermanentPortal,
  indexPermanentPortals,
  permanentPortalSummary,
} from "./portal-permanent.js";
import { resolvePortalTlsHostname } from "./portal-tls-hostname.js";

type PortalEntry = {
  id: string;
  title: string;
  description?: string;
  path?: string;
  origin?: string;
  /** Config name when `gateway.portals.permanent` declares this local portal. */
  permanent?: string;
  target: PortalTarget;
  resourceOwnerKey?: string;
  token: string;
  cookieNamespace: string;
  listenPort: number;
  createdAtMs: number;
  publicOrigin: string;
  partitionedCookies: boolean;
};

type PortalRuntimeEntry = {
  portal: PortalEntry;
  servers: HttpServer[];
  upgradedSockets: Set<Duplex>;
  onClose?: () => Promise<void> | void;
  claim?: TailscaleRouteClaim;
  detachOwner?: () => void;
  ingressSignal?: AbortSignal;
  revoked?: boolean;
  responses: Set<ServerResponse>;
};

function removePortalServers(shared: HttpServer[], owned: readonly HttpServer[]): void {
  for (const server of owned) {
    const index = shared.indexOf(server);
    if (index >= 0) {
      shared.splice(index, 1);
    }
  }
}

type GatewayPortalOpenParams = {
  targetPort: number;
  target?: PortalTarget;
  /** Revalidated before metadata mutation or publication after asynchronous listener startup. */
  assertCurrent?: () => void;
  /** Resource lifetime, independent of the operation or actor that created the link. */
  ownerSignal?: AbortSignal;
  /** Internal resource identity; scoped resources must not adopt a global portal's lifetime. */
  resourceOwnerKey?: string;
  /** Ownership transfers to open; unused targets are released even when it rejects or reuses a portal. */
  onClose?: () => Promise<void> | void;
  origin?: string;
  title?: string;
  description?: string;
  path?: string;
};

export type GatewayPortalService = Omit<
  ReturnType<typeof createGatewayPortalService>,
  "startIngress" | "startPermanent"
>;

type PortalOperationOwner = {
  environmentId: string;
  ownerEpoch: number;
  resourceOwnerKey?: string;
  assertCurrent(): void;
  ownershipError: string;
  prepareTarget(port: number): Promise<{
    connect: () => Promise<Duplex>;
    close: () => Promise<void> | void;
    assertCurrent?: () => void;
    ownerSignal?: AbortSignal;
    origin?: string;
  }>;
};

/** Callers retain admission and resource authority; the portal owner settles target custody. */
export function createPortalOperations(
  service: GatewayPortalService,
  owner?: PortalOperationOwner,
  onChanged?: () => void,
) {
  const list = () => {
    owner?.assertCurrent();
    const portals = owner
      ? service.listWorkerPortals(owner.environmentId, owner.ownerEpoch, owner.resourceOwnerKey)
      : service.list();
    owner?.assertCurrent();
    return { portals };
  };
  return {
    list,
    async close(rawId: string) {
      const id = rawId.trim();
      if (owner && !list().portals.some((portal) => portal.id === id)) {
        throw new Error(owner.ownershipError);
      }
      await service.close(id, owner?.assertCurrent.bind(owner));
      onChanged?.();
      owner?.assertCurrent();
      return { closed: true };
    },
    async open(request: { port: number; title?: string; description?: string; path?: string }) {
      owner?.assertCurrent();
      const connection = await owner?.prepareTarget(request.port);
      try {
        owner?.assertCurrent();
        connection?.assertCurrent?.();
        connection?.ownerSignal?.throwIfAborted();
      } catch (error) {
        await connection?.close();
        throw error;
      }
      const opened = await service.open({
        targetPort: request.port,
        ...(owner && connection
          ? {
              target: {
                kind: "worker" as const,
                environmentId: owner.environmentId,
                ownerEpoch: owner.ownerEpoch,
                remotePort: request.port,
                connect: connection.connect,
              },
              assertCurrent: owner.assertCurrent.bind(owner),
              onClose: connection.close,
              resourceOwnerKey: owner.resourceOwnerKey,
              ownerSignal: connection.ownerSignal,
              origin: connection.origin,
            }
          : {}),
        ...(request.title !== undefined ? { title: request.title } : {}),
        ...(request.description !== undefined ? { description: request.description } : {}),
        ...(request.path !== undefined ? { path: request.path } : {}),
      });
      // Publication transfers custody; an ended invocation only loses access to its result.
      onChanged?.();
      owner?.assertCurrent();
      return opened;
    },
  };
}

export function redactPortalSummary(summary: PortalSummary): PortalSummary {
  const { tokenQuery: _tokenQuery, url: _url, ...redacted } = summary;
  return redacted;
}

async function formatPortalHost(host: string): Promise<string> {
  // Wildcard listeners already accept LAN connections. Publish their actual LAN
  // address here rather than asking clients to reconstruct it from the Gateway URL.
  const lanHost =
    host === "0.0.0.0" || host === "::"
      ? await resolveAdvertisedLanHostCore().catch(() => null)
      : null;
  const openableHost = lanHost ?? (host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host);
  return openableHost.includes(":") ? `[${openableHost}]` : openableHost;
}

/** Dedicated loopback ingress; registry lookup remains owned by the portal service. */
function createPortalIngress(params: {
  port: number;
  httpServers: HttpServer[];
  request: (req: IncomingMessage, res: ServerResponse) => void;
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}): { start: () => Promise<number>; close: () => Promise<void> } {
  const server = createHttpServer(params.request);
  server.on("upgrade", params.upgrade);
  let startup: Promise<number> | undefined;
  let closed = false;
  return {
    start: () => {
      if (closed) {
        return Promise.reject(new Error("Portal ingress is closed"));
      }
      // Registration and memoization precede binding, so concurrent opens share one listener.
      if (!startup) {
        params.httpServers.push(server);
        startup = (async () => {
          try {
            await listenGatewayHttpServer({
              httpServer: server,
              bindHost: "127.0.0.1",
              port: params.port,
              retryEaddrinuse: false,
              serviceName: "portal ingress",
              endpointScheme: "http",
            });
            const address = server.address();
            if (!address || typeof address === "string") {
              throw new Error("Portal ingress did not resolve its listener port");
            }
            return address.port;
          } catch (error) {
            removePortalServers(params.httpServers, [server]);
            throw error;
          }
        })();
      }
      return startup;
    },
    close: async () => {
      closed = true;
      // Settle binding before closing: close during startup must not leave a late listener alive.
      await startup?.catch(() => undefined);
      removePortalServers(params.httpServers, [server]);
      await closeHttpServers([server], { force: true });
    },
  };
}

/** Match only a single DNS hostname authority; forwarded headers never select a portal. */
function portalIngressHostname(host: string | undefined): string | undefined {
  if (!host || !/^[a-z0-9.-]+(?::443)?$/iu.test(host)) {
    return undefined;
  }
  return host.toLowerCase().replace(/:443$/u, "");
}

function createPortalProxyHandlers(
  resolveRuntime: (req: IncomingMessage) => PortalRuntimeEntry | undefined,
  tls: boolean,
  getGatewayIdentityHeaders?: () => readonly string[],
) {
  return {
    request: (req: IncomingMessage, res: ServerResponse) => {
      const runtime = resolveRuntime(req);
      if (!runtime) {
        res.writeHead(404);
        res.end("Unknown portal");
        return;
      }
      runtime.responses.add(res);
      res.once("close", () => runtime.responses.delete(res));
      handlePortalProxyRequest({
        req,
        res,
        target: runtime.portal,
        tls,
        identityHeaders: getGatewayIdentityHeaders?.(),
      });
    },
    upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const runtime = resolveRuntime(req);
      if (!runtime) {
        // HTTP relinquishes upgraded sockets; own errors while the 404 flushes.
        socket.once("error", () => socket.destroy());
        rejectWebSocketUpgrade(socket, {
          status: 404,
          body: { contentType: "text/plain; charset=utf-8", text: "Unknown portal" },
        });
        return;
      }
      handlePortalProxyUpgrade({
        req,
        socket,
        head,
        target: runtime.portal,
        upgradedSockets: runtime.upgradedSockets,
        tls,
        identityHeaders: getGatewayIdentityHeaders?.(),
      });
    },
  };
}

/** Creates the gateway-lifetime registry and per-portal transport listeners. */
export function createGatewayPortalService(params: {
  httpBindHosts: readonly string[];
  tlsOptions?: TlsOptions;
  httpServers: HttpServer[];
  /** Current ingress identity headers; authentication policy can reload without restarting portals. */
  getGatewayIdentityHeaders?: () => readonly string[];
  ingress?: GatewayPortalIngressConfig;
  managedTailscale?: boolean;
  gatewayOrigins?: readonly string[];
  permanent?: GatewayPortalPermanentConfig;
}) {
  const entries = new Map<string, PortalRuntimeEntry>();
  // Config owns permanent metadata by app port; an explicit close holds it shut until restart or reopen.
  const permanent = indexPermanentPortals(params.permanent);
  const closedPermanentPorts = new Set<number>();
  const permanentRetry: {
    timer?: ReturnType<typeof setTimeout>;
    delayMs: number;
    started: boolean;
    failing: boolean;
    onChanged: () => void;
    warn: (message: string) => void;
  } = { delayMs: 0, started: false, failing: false, onChanged: () => {}, warn: () => {} };
  const operations = new Map<string, Promise<void>>();
  let closed = false;
  const isGatewayListener = (target: PortalTarget) =>
    target.kind === "local" &&
    params.httpServers.some((server) => {
      const address = server.address();
      return address !== null && typeof address !== "string" && address.port === target.port;
    });
  const isAvailable = (runtime: PortalRuntimeEntry) =>
    !closed &&
    !isGatewayListener(runtime.portal.target) &&
    !runtime.revoked &&
    !runtime.ingressSignal?.aborted &&
    (!runtime.claim || runtime.claim.isActive());
  const ingressDomain = params.ingress?.domain.toLowerCase();
  if (
    ingressDomain &&
    (!isValidPortalIngressDomain(ingressDomain) ||
      params.gatewayOrigins?.some((origin) =>
        portalIngressConflictsWithOrigin(ingressDomain, origin),
      ))
  ) {
    throw new Error(
      "Portal ingress must use a valid separate DNS domain from the Gateway and Control UI",
    );
  }
  const lookupIngress = (host: string | undefined) => {
    const hostname = portalIngressHostname(host);
    if (!hostname || closed) {
      return undefined;
    }
    // The portal registry is the only routing authority; unknown and retired hosts have no target.
    for (const runtime of entries.values()) {
      if (isAvailable(runtime) && runtime.portal.publicOrigin === `https://${hostname}`) {
        return runtime;
      }
    }
    return undefined;
  };
  const ingress = params.ingress
    ? createPortalIngress({
        port: params.ingress.port,
        httpServers: params.httpServers,
        ...createPortalProxyHandlers(
          (req) => lookupIngress(req.headers.host),
          true,
          params.getGatewayIdentityHeaders,
        ),
      })
    : undefined;

  const summarize = (portal: PortalEntry): PortalOpenResult => {
    const tokenQuery = `openclaw_portal=${portal.token}`;
    const publicUrl = `${portal.publicOrigin}${portal.path ?? "/"}`;
    const openableUrl = new URL(publicUrl);
    openableUrl.searchParams.set("openclaw_portal", portal.token);
    return {
      id: portal.id,
      title: portal.title,
      port: portal.target.kind === "local" ? portal.target.port : portal.target.remotePort,
      listenPort: portal.listenPort,
      tokenQuery,
      url: openableUrl.toString(),
      publicUrl,
      exposure: {
        // A DNS/TLS name does not expose a direct listener bound only to loopback.
        // Ingress can expose a loopback backend, but never proves viewer access.
        kind:
          isLoopbackHost(openableUrl.hostname) ||
          (!ingress && !params.managedTailscale && params.httpBindHosts.every(isLoopbackHost))
            ? "loopback-only"
            : "non-loopback",
        browserReachability: "unverified",
      },
      ...(portal.path ? { path: portal.path } : {}),
      ...(portal.description ? { description: portal.description } : {}),
      ...(portal.origin ? { origin: portal.origin } : {}),
      ...(portal.permanent
        ? {
            permanent: permanentPortalSummary(
              portal.permanent,
              portal.target.kind === "local" ? permanent.get(portal.target.port) : undefined,
            ),
          }
        : {}),
      createdAtMs: portal.createdAtMs,
    };
  };

  const serialize = <T>(id: string, operation: () => Promise<T>): Promise<T> =>
    enqueueKeyedTask({ tails: operations, key: id, task: operation });

  const closeEntry = async (id: string): Promise<void> => {
    const runtime = entries.get(id);
    if (!runtime) {
      return;
    }
    // Remove authority before asynchronous teardown so no request can rediscover a closing portal.
    entries.delete(id);
    removePortalServers(params.httpServers, runtime.servers);
    for (const socket of runtime.upgradedSockets) {
      socket.destroy();
    }
    runtime.upgradedSockets.clear();
    for (const response of runtime.responses) {
      response.destroy();
    }
    runtime.responses.clear();
    runtime.detachOwner?.();
    // Release every owned resource even if a route owner reports a teardown error.
    const cleanup = await Promise.allSettled([
      closeHttpServers(runtime.servers, { force: true }),
      Promise.resolve().then(() => runtime.claim?.stop()),
      Promise.resolve().then(() => runtime.onClose?.()),
    ]);
    const failure = cleanup.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
  };

  const summarizeEntries = (selected: Iterable<PortalRuntimeEntry>): PortalSummary[] =>
    Array.from(selected)
      .filter(isAvailable)
      .map(({ portal }) => summarize(portal))
      .toSorted(
        (left, right) => left.createdAtMs - right.createdAtMs || left.id.localeCompare(right.id),
      );

  const ensurePermanent = async () => {
    permanentRetry.timer = undefined;
    let changed = false;
    let failure: unknown;
    for (const port of permanent.keys()) {
      const runtime = entries.get(`p${port}`);
      if (closed || closedPermanentPorts.has(port) || (runtime && isAvailable(runtime))) {
        continue;
      }
      try {
        await service.open({ targetPort: port });
        changed = true;
      } catch (error) {
        failure ??= error;
      }
    }
    if (changed) {
      permanentRetry.onChanged();
    }
    if (failure === undefined || closed) {
      permanentRetry.delayMs = 0;
      permanentRetry.failing = false;
      return;
    }
    // Ingress can start after the Gateway listener (managed Serve); retry without blocking startup.
    if (!permanentRetry.failing) {
      permanentRetry.warn(`permanent portal unavailable, retrying: ${formatErrorMessage(failure)}`);
    }
    permanentRetry.failing = true;
    permanentRetry.delayMs = Math.min(Math.max(permanentRetry.delayMs * 2, 1_000), 30_000);
    schedulePermanent(permanentRetry.delayMs);
  };
  function schedulePermanent(delayMs: number) {
    if (!permanentRetry.started || closed || permanentRetry.timer) {
      return;
    }
    permanentRetry.timer = setTimeout(() => void ensurePermanent(), delayMs);
    permanentRetry.timer.unref?.();
  }

  const service = {
    startIngress: async () => {
      await ingress?.start();
    },
    /** Opens config-permanent portals after the Gateway listener starts; never blocks startup. */
    startPermanent: (options: { onChanged: () => void; warn: (message: string) => void }) => {
      if (permanent.size === 0 || permanentRetry.started) {
        return;
      }
      Object.assign(permanentRetry, options, { started: true });
      schedulePermanent(0);
    },
    open: async (input: GatewayPortalOpenParams) => {
      const target: PortalTarget = input.target ?? { kind: "local", port: input.targetPort };
      const targetPort = target.kind === "local" ? target.port : target.remotePort;
      const resourceOwnerSuffix =
        input.resourceOwnerKey === undefined
          ? ""
          : `-owner-${sha256HexPrefixCore(input.resourceOwnerKey, 32)}`;
      const id =
        target.kind === "local"
          ? `p${targetPort}`
          : `p${targetPort}${resourceOwnerSuffix}-worker-${sha256HexPrefixCore(target.environmentId, 32)}-${target.ownerEpoch}`;
      return await serialize(id, async () => {
        let releaseTarget = input.onClose;
        try {
          if (closed) {
            throw new Error("portals unavailable");
          }
          if (isGatewayListener(target)) {
            throw new Error(
              "Portal target cannot be a Gateway-owned listener. Choose your app’s port.",
            );
          }
          input.assertCurrent?.();
          input.ownerSignal?.throwIfAborted();
          let existing = entries.get(id);
          if (existing && !isAvailable(existing)) {
            await closeEntry(id);
            input.assertCurrent?.();
            input.ownerSignal?.throwIfAborted();
            if (closed) {
              throw new Error("portals unavailable");
            }
            existing = undefined;
          }
          const permanentEntry = target.kind === "local" ? permanent.get(targetPort) : undefined;
          if (existing?.portal.permanent) {
            // Config owns a permanent portal's metadata; callers reuse its link.
            return summarize(existing.portal);
          }
          if (existing) {
            existing.portal.title = input.title?.trim() || existing.portal.title;
            for (const key of ["description", "path", "origin"] as const) {
              if (input[key] !== undefined) {
                existing.portal[key] = input[key];
              }
            }
            return summarize(existing.portal);
          }
          if (params.httpBindHosts.length === 0) {
            throw new Error("Gateway listener must start before opening a portal");
          }

          const managed =
            !ingress && params.managedTailscale ? getTailscalePublishedOrigin() : undefined;
          if (!ingress && params.managedTailscale && (!managed || managed.signal.aborted)) {
            throw new Error(
              "Private portal ingress unavailable: the managed Tailscale route is not active",
            );
          }
          const gatewayPublication = getTailscalePublishedOrigin();
          if (
            ingressDomain &&
            gatewayPublication &&
            portalIngressConflictsWithOrigin(ingressDomain, gatewayPublication.origin)
          ) {
            throw new Error("Portal ingress domain conflicts with the managed Gateway hostname");
          }
          const bindHosts = managed ? ["127.0.0.1"] : params.httpBindHosts;
          const tlsOptions = managed ? undefined : params.tlsOptions;
          const portal: PortalEntry = {
            id,
            ...(input.resourceOwnerKey !== undefined
              ? { resourceOwnerKey: input.resourceOwnerKey }
              : {}),
            ...(permanentEntry
              ? {
                  title: permanentEntry.title ?? `Port ${targetPort}`,
                  permanent: permanentEntry.name,
                  ...(permanentEntry.description
                    ? { description: permanentEntry.description }
                    : {}),
                  ...(permanentEntry.path ? { path: permanentEntry.path } : {}),
                }
              : {
                  title: input.title?.trim() || `Port ${targetPort}`,
                  ...(input.description ? { description: input.description } : {}),
                  ...(input.path ? { path: input.path } : {}),
                }),
            ...(input.origin ? { origin: input.origin } : {}),
            target,
            token: randomBytes(32).toString("hex"),
            cookieNamespace: randomBytes(16).toString("hex"),
            listenPort: 0,
            createdAtMs: Date.now(),
            publicOrigin: "",
            // Every HTTPS portal can be embedded from another site, not only wildcard ingress.
            partitionedCookies: Boolean(ingress || managed || tlsOptions),
          };
          const upgradedSockets = new Set<Duplex>();
          const responses = new Set<ServerResponse>();
          const { request, upgrade } = createPortalProxyHandlers(
            () => {
              const runtime = entries.get(id);
              return runtime?.portal === portal && isAvailable(runtime) ? runtime : undefined;
            },
            Boolean(managed || tlsOptions),
            params.getGatewayIdentityHeaders,
          );
          const servers = ingress
            ? []
            : bindHosts.map(() =>
                tlsOptions ? createHttpsServer(tlsOptions, request) : createHttpServer(request),
              );
          for (const server of servers) {
            server.on("upgrade", upgrade);
          }
          // Registration precedes every bind so whole-gateway cleanup owns partial startup.
          params.httpServers.push(...servers);
          let claim: TailscaleRouteClaim | undefined;
          try {
            if (ingress) {
              portal.listenPort = await ingress.start();
              if (target.kind === "local" && portal.listenPort === targetPort) {
                throw new Error("Portal target port must differ from the portal ingress listener");
              }
              portal.publicOrigin = `https://${randomBytes(16).toString("hex")}.${ingressDomain}`;
            } else {
              const primaryServer = servers[0];
              const primaryHost = bindHosts[0];
              if (!primaryServer || !primaryHost) {
                throw new Error("Missing primary portal HTTP server");
              }
              await listenGatewayHttpServer({
                httpServer: primaryServer,
                bindHost: primaryHost,
                port: 0,
                retryEaddrinuse: false,
                serviceName: "portal",
                endpointScheme: tlsOptions ? "https" : "http",
              });
              const address = primaryServer.address();
              if (!address || typeof address === "string") {
                throw new Error("Portal listener failed to resolve its port");
              }
              // A rare allocation of an inactive target's port fails without self-dialing.
              if (target.kind === "local" && address.port === targetPort) {
                throw new Error(`Portal listener repeatedly allocated target port ${targetPort}`);
              }
              portal.listenPort = address.port;
              for (const [index, host] of bindHosts.entries()) {
                if (index === 0) {
                  continue;
                }
                const server = servers[index];
                if (!server) {
                  throw new Error(`Missing portal HTTP server for bind host ${host}`);
                }
                await listenGatewayHttpServer({
                  httpServer: server,
                  bindHost: host,
                  port: portal.listenPort,
                  retryEaddrinuse: false,
                  serviceName: "portal",
                  endpointScheme: tlsOptions ? "https" : "http",
                });
              }
              if (managed) {
                // The backend ephemeral port selects a distinct external HTTPS port; Tailscale
                // atomically rejects occupied routes rather than adopting or replacing them.
                const httpsPort = portal.listenPort;
                const gatewayUrl = new URL(managed.origin);
                if (httpsPort === Number(gatewayUrl.port || 443)) {
                  throw new Error("Portal HTTPS port conflicts with the Gateway origin");
                }
                const assertServeCurrent = () => {
                  input.assertCurrent?.();
                  if (closed || managed.signal.aborted) {
                    throw new Error("Private portal ingress closed during startup");
                  }
                };
                assertServeCurrent();
                claim = await claimTailscaleServePort(
                  portal.listenPort,
                  httpsPort,
                  assertServeCurrent,
                );
                if (!claim.isActive() || managed.signal.aborted) {
                  throw new Error("Private portal ingress lost during startup");
                }
                gatewayUrl.port = String(httpsPort);
                if (params.gatewayOrigins?.includes(gatewayUrl.origin)) {
                  throw new Error("Portal HTTPS origin conflicts with the web app");
                }
                portal.publicOrigin = gatewayUrl.origin;
              } else {
                const bindHostname = await formatPortalHost(primaryHost);
                const hostname = tlsOptions
                  ? resolvePortalTlsHostname(tlsOptions, params.gatewayOrigins ?? [], bindHostname)
                  : bindHostname;
                portal.publicOrigin = `${tlsOptions ? "https" : "http"}://${hostname}:${portal.listenPort}`;
              }
            }
            if (closed) {
              throw new Error("portals unavailable");
            }
            // A queued successor must not discover a portal created by a now-revoked turn.
            input.assertCurrent?.();
            input.ownerSignal?.throwIfAborted();
            if (managed && (managed.signal.aborted || !claim?.isActive())) {
              throw new Error("Private portal ingress lost before publication");
            }
          } catch (error) {
            removePortalServers(params.httpServers, servers);
            for (const socket of upgradedSockets) {
              socket.destroy();
            }
            await Promise.all([closeHttpServers(servers, { force: true }), claim?.stop()]);
            throw error;
          }
          const runtime: PortalRuntimeEntry = {
            portal,
            servers,
            upgradedSockets,
            ...(input.onClose ? { onClose: input.onClose } : {}),
            claim,
            responses,
            ingressSignal: managed?.signal,
          };
          entries.set(id, runtime);
          const ownerSignals = [input.ownerSignal, managed?.signal].filter(
            (signal): signal is AbortSignal => signal !== undefined,
          );
          if (claim || ownerSignals.length) {
            const retire = () => {
              // Capture this exact lifetime: an old claim must never close a reopened portal.
              if (entries.get(id) === runtime) {
                runtime.revoked = true;
                void serialize(id, async () => {
                  if (entries.get(id) === runtime) {
                    await closeEntry(id);
                  }
                })
                  .catch(() => undefined)
                  .finally(() => {
                    if (portal.permanent) {
                      // A lost route is not an operator close; bring the permanent portal back.
                      schedulePermanent(0);
                    }
                  });
              }
            };
            for (const signal of ownerSignals) {
              signal.addEventListener("abort", retire, { once: true });
            }
            runtime.detachOwner = () => {
              for (const signal of ownerSignals) {
                signal.removeEventListener("abort", retire);
              }
            };
            if (claim) {
              void claim.exited.then(retire, retire);
            }
          }
          releaseTarget = undefined;
          if (permanentEntry) {
            closedPermanentPorts.delete(targetPort);
          }
          return summarize(portal);
        } finally {
          await releaseTarget?.();
        }
      });
    },
    list: () => summarizeEntries(entries.values()),
    /** Permanent portals an operator closed; the Control UI offers to reopen them. */
    listClosedPermanent: (): ClosedPermanentPortal[] =>
      [...closedPermanentPorts].flatMap((port) => closedPermanentPortal(port, permanent.get(port))),
    listWorkerPortals: (environmentId: string, ownerEpoch: number, resourceOwnerKey?: string) =>
      summarizeEntries(
        [...entries.values()].filter(
          ({ portal }) =>
            portal.target.kind === "worker" &&
            portal.target.environmentId === environmentId &&
            portal.target.ownerEpoch === ownerEpoch &&
            (resourceOwnerKey === undefined || portal.resourceOwnerKey === resourceOwnerKey),
        ),
      ),
    close: (id: string, assertCurrent?: () => void) =>
      serialize(id, () => {
        assertCurrent?.();
        const portal = entries.get(id)?.portal;
        if (portal?.permanent && portal.target.kind === "local") {
          // Closing withdraws the link now; the permanent portal returns on restart or reopen.
          closedPermanentPorts.add(portal.target.port);
        }
        return closeEntry(id);
      }),
    closeWorkerPortals: async (environmentId: string, ownerEpoch?: number) => {
      const environmentSuffix = `-worker-${sha256HexPrefixCore(environmentId, 32)}-`;
      // Include in-flight opens so teardown fences a listener still awaiting its bind.
      const ids = [...new Set([...entries.keys(), ...operations.keys()])].filter((id) => {
        const separator = id.indexOf(environmentSuffix);
        return (
          separator >= 0 &&
          (ownerEpoch === undefined ||
            id.slice(separator + environmentSuffix.length) === String(ownerEpoch))
        );
      });
      await Promise.all(ids.map((id) => serialize(id, () => closeEntry(id))));
    },
    closeAll: async () => {
      closed = true;
      clearTimeout(permanentRetry.timer);
      const ids = new Set([...entries.keys(), ...operations.keys()]);
      try {
        await Promise.all([...ids].map((id) => serialize(id, () => closeEntry(id))));
      } finally {
        await ingress?.close();
      }
    },
  };
  return service;
}
