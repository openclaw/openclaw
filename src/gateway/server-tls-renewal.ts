import { unwatchFile, watchFile } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { Server as HttpsServer } from "node:https";
import { isDeepStrictEqual } from "node:util";
import type { GatewayScheduledJob, GatewayScheduler } from "../infra/gateway-scheduler.js";
import { loadGatewayTlsServerRuntime, type GatewayTlsRuntime } from "../infra/tls/gateway.js";

// OpenSSL's TLS server purpose accepts serverAuth and the two legacy SGC purposes.
const SERVER_AUTH_USAGES = new Set([
  "1.3.6.1.5.5.7.3.1",
  "1.3.6.1.4.1.311.10.3.3",
  "2.16.840.1.113730.4.1",
]);

/** Renew only the running listener's accepted paths; TLS topology remains startup-owned. */
export function startGatewayTlsRenewal(params: {
  scheduler: GatewayScheduler;
  runtime: GatewayTlsRuntime;
  servers: readonly HttpServer[];
  enabled: boolean;
  onRenewed: () => Promise<void>;
  log: { info: (message: string) => void; warn: (message: string) => void };
}) {
  const { runtime } = params;
  const scheduler = params.scheduler.scope();
  const options = runtime.tlsOptions;
  if (!runtime.enabled || !options || scheduler.signal.aborted) {
    return undefined;
  }
  const paths = [runtime.certPath, runtime.keyPath, runtime.caPath].filter(
    (value): value is string => Boolean(value),
  );
  let enabled = params.enabled;
  let epoch = 0;
  let refreshJob: GatewayScheduledJob | undefined;
  let pendingValidFrom: Date | undefined;
  let pending = Promise.resolve();
  const isCurrent = (expected: number) =>
    enabled && !scheduler.signal.aborted && epoch === expected;
  const scheduleRefresh = (validFrom?: Date) => {
    pendingValidFrom = validFrom;
    const expected = ++epoch;
    refreshJob?.cancel();
    if (!isCurrent(expected)) {
      if (!enabled && !scheduler.signal.aborted) {
        params.log.info("gateway TLS renewal deferred (gateway.reload.mode=off)");
      }
      return;
    }
    refreshJob = scheduler.schedule({
      id: "gateway:tls-renewal",
      ...(validFrom ? { atMs: validFrom.getTime() } : { delayMs: 300 }),
      run: () =>
        (pending = pending
          .then(async () => {
            if (!isCurrent(expected)) {
              return;
            }
            pendingValidFrom = undefined;
            const next = await loadGatewayTlsServerRuntime({
              enabled: true,
              autoGenerate: false,
              certPath: runtime.certPath,
              keyPath: runtime.keyPath,
              caPath: runtime.caPath,
            });
            if (!isCurrent(expected)) {
              return;
            }
            if (!next.enabled || !next.tlsOptions) {
              throw new Error(next.error ?? "TLS renewal did not produce listener material");
            }
            if (isDeepStrictEqual(options, next.tlsOptions)) {
              return;
            }
            if (
              next.extendedKeyUsage &&
              !next.extendedKeyUsage.some((oid) => SERVER_AUTH_USAGES.has(oid))
            ) {
              throw new Error(
                "certificate extended key usage does not allow TLS server authentication",
              );
            }
            const now = scheduler.now();
            if (next.validTo.getTime() <= now) {
              throw new Error(`certificate expired at ${next.validTo.toISOString()}`);
            }
            if (next.validFrom.getTime() > now) {
              params.log.warn(
                `gateway TLS renewal deferred: certificate is not yet valid; keeping the current certificate and retrying at ${next.validFrom.toISOString()}`,
              );
              scheduleRefresh(next.validFrom);
              return;
            }
            // No await between ownership validation and publication. Every HTTPS
            // sibling and future listener must use the same accepted material.
            for (const server of params.servers) {
              if (server instanceof HttpsServer) {
                server.setSecureContext(next.tlsOptions);
              }
            }
            Object.assign(options, next.tlsOptions);
            runtime.fingerprintSha256 = next.fingerprintSha256;
            await params.onRenewed().catch((error: unknown) => {
              params.log.warn(`gateway TLS renewed but discovery refresh failed: ${String(error)}`);
            });
            params.log.info("gateway TLS certificate renewed without restarting listeners");
          })
          .catch((error: unknown) => {
            if (isCurrent(expected)) {
              params.log.warn(
                `gateway TLS renewal failed; keeping accepted material: ${String(error)}`,
              );
            }
          })),
    });
  };
  const requestRefresh = () => scheduleRefresh();
  // Inode watches miss certificate symlinks and projected-secret directory swaps.
  // Poll only these accepted paths outside request handling, at most once a second.
  for (const path of paths) {
    watchFile(path, { interval: 1000, persistent: false }, requestRefresh);
  }
  requestRefresh();
  return {
    name: "tls-renewal",
    getPendingValidFrom: () =>
      scheduler.signal.aborted ? undefined : pendingValidFrom?.toISOString(),
    setEnabled: (next: boolean) => {
      if (enabled !== next) {
        enabled = next;
        requestRefresh();
      }
    },
    async stop() {
      scheduler.beginClose();
      for (const path of paths) {
        unwatchFile(path, requestRefresh);
      }
      await scheduler.stop();
    },
  };
}
