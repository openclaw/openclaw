import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { computeBackoff, sleepWithAbort, type BackoffPolicy } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isTailscaleRouteOwnershipConflictError } from "../infra/tailscale-route-ownership-error.js";
import { TailscaleServeDisabledError } from "../infra/tailscale-serve-disabled-error.js";
import { TailscaleServePathPermissionError } from "../infra/tailscale-serve-path-permission-error.js";
import {
  claimTailscaleRoute,
  claimTailscaleServePort,
  getTailnetHostname,
  getTailnetHostnameAfterServe,
  hasTailscaleFunnelRouteForPort,
} from "../infra/tailscale.js";
import { resolveTailscalePublishedHost } from "../shared/tailscale-status.js";
import type { GatewayTailscaleIngressEndpoint } from "./ingress-attribution.js";
import {
  prepareTailscalePublishedOrigin,
  registerTailscaleSandboxReconciler,
} from "./tailscale-published-origin.js";

const RECLAIM_BACKOFF: BackoffPolicy = {
  initialMs: 1_000,
  maxMs: 60_000,
  factor: 2,
  jitter: 0.2,
};

function canRetryRouteClaim(error: unknown, signal?: AbortSignal): boolean {
  return (
    !signal?.aborted &&
    !(error instanceof AggregateError) &&
    !isTailscaleRouteOwnershipConflictError(error)
  );
}

async function retryRouteClaim<T>(
  claim: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  onRetry: (error: unknown) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    await sleepWithAbort(computeBackoff(RECLAIM_BACKOFF, attempt), signal, { ref: false });
    try {
      return await claim(signal);
    } catch (error) {
      if (!canRetryRouteClaim(error, signal)) {
        throw error;
      }
      onRetry(error);
    }
  }
}

export async function startGatewayTailscaleExposure(params: {
  tailscaleMode: "off" | "serve" | "funnel";
  port: number;
  backend?: GatewayTailscaleIngressEndpoint;
  sandbox?: () => Promise<{ targetPort: number; httpsPort: number }>;
  sandboxWanted?: boolean;
  preserveFunnel?: boolean;
  controlUiBasePath?: string;
  logTailscale: { info: (msg: string) => void; warn: (msg: string) => void };
  signal?: AbortSignal;
}): Promise<(() => Promise<void>) | null> {
  if (params.tailscaleMode === "off") {
    return null;
  }
  if (!params.backend) {
    throw new Error("Managed Tailscale ingress failed to start");
  }
  const backendTarget = params.backend.port;
  const effectiveMode = params.tailscaleMode;
  if (params.tailscaleMode === "serve" && params.preserveFunnel === true) {
    let preservedFunnel: boolean;
    try {
      preservedFunnel = await hasTailscaleFunnelRouteForPort(params.port);
    } catch (error) {
      params.logTailscale.warn(
        `serve not changed because external Funnel status could not be inspected: ${formatErrorMessage(error)}`,
      );
      throw error;
    }
    if (preservedFunnel) {
      params.logTailscale.warn(
        `external Tailscale Funnel for port ${params.port} remains active only for plugin-authenticated webhook routes; Gateway-authenticated routes reject its unattributable ingress. ` +
          "First configure a durable gateway password (gateway.auth.password or OPENCLAW_GATEWAY_PASSWORD) and set gateway.auth.mode=password, " +
          "then run `openclaw config set gateway.tailscale.mode funnel` and `openclaw config unset gateway.tailscale.preserveFunnel`; " +
          "see https://docs.openclaw.ai/gateway/tailscale#public-internet-funnel-%2B-shared-password",
      );
      return null;
    }
  }

  let sandboxWanted = params.sandboxWanted ?? true;
  let sandboxChange = new AbortController();
  const claimRoute = async (signal?: AbortSignal) => {
    let claim: Awaited<ReturnType<typeof claimTailscaleRoute>> | undefined;
    let clearPublishedOrigin: (() => void) | undefined;
    let sandboxClaim: Awaited<ReturnType<typeof claimTailscaleServePort>> | undefined;
    let reclaimSandbox: ((signal?: AbortSignal) => Promise<void>) | undefined;
    let sandboxBlocked = false;
    const stopSandbox = async () => {
      const retiringClaim = sandboxClaim;
      sandboxClaim = undefined;
      try {
        await retiringClaim?.stop();
      } catch (error) {
        throw new AggregateError([error], "Tailscale sandbox claim cleanup failed", {
          cause: error,
        });
      }
    };
    const stop = async () => {
      try {
        await stopSandbox();
      } finally {
        await claim?.stop();
      }
    };
    try {
      claim = await claimTailscaleRoute(
        effectiveMode,
        backendTarget,
        params.port,
        params.logTailscale.info,
        signal,
      );
      const hostname = (
        params.tailscaleMode === "serve" ? getTailnetHostnameAfterServe() : getTailnetHostname()
      ).catch((error: unknown) => {
        params.logTailscale.warn(
          `Could not read the Tailscale hostname; managed portal ingress is unavailable: ${formatErrorMessage(error)}`,
        );
        return null;
      });
      const host = await racePromiseWithAbortSignal(hostname, signal, (aborted) => aborted.reason);
      signal?.throwIfAborted();
      if (!claim.isActive()) {
        throw new Error(`Managed Tailscale ${params.tailscaleMode} claim exited during startup`);
      }
      const publicHost =
        host &&
        resolveTailscalePublishedHost({
          tailscaleMode: effectiveMode,
          tailnetHost: host,
        });
      let getSandboxOrigin: (() => string | undefined) | undefined;
      if (publicHost && effectiveMode === "serve" && params.sandbox) {
        try {
          const { targetPort, httpsPort } = await params.sandbox();
          const origin = new URL(`https://${publicHost}`);
          origin.port = String(httpsPort);
          if (!origin.port) {
            throw new Error("The sandbox HTTPS port must differ from the Gateway HTTPS port");
          }
          reclaimSandbox = async (claimSignal) => {
            sandboxClaim = await claimTailscaleServePort(
              targetPort,
              httpsPort,
              () => {
                if (!claim?.isActive()) {
                  throw new Error("The managed Gateway Serve claim has exited");
                }
              },
              claimSignal,
            );
          };
          getSandboxOrigin = () =>
            claim?.isActive() && sandboxClaim?.isActive() ? origin.origin : undefined;
          if (sandboxWanted) {
            await reclaimSandbox(signal);
          }
        } catch (error) {
          if (error instanceof AggregateError) {
            throw error;
          }
          signal?.throwIfAborted();
          if (!canRetryRouteClaim(error, signal)) {
            sandboxBlocked = true;
          }
          params.logTailscale.warn(
            `Tailscale sandbox route unavailable; the Gateway route is unchanged: ${formatErrorMessage(error)}`,
          );
        }
      }
      signal?.throwIfAborted();
      if (!claim.isActive()) {
        throw new Error(`Managed Tailscale ${params.tailscaleMode} claim exited during startup`);
      }
      if (publicHost) {
        clearPublishedOrigin = prepareTailscalePublishedOrigin({
          origin: `https://${publicHost}`,
          mode: effectiveMode,
          getSandboxOrigin,
        });
      }
      const uiPath = params.controlUiBasePath ? `${params.controlUiBasePath}/` : "/";
      params.logTailscale.info(
        publicHost
          ? `${effectiveMode} enabled: https://${publicHost}${uiPath} (WS via wss://${publicHost})`
          : `${effectiveMode} enabled`,
      );
      const recoverSandbox = async (sandboxSignal: AbortSignal) => {
        const reclaim = reclaimSandbox;
        if (!reclaim) {
          return;
        }
        for (;;) {
          sandboxSignal.throwIfAborted();
          const changed = sandboxChange.signal;
          const current = AbortSignal.any([sandboxSignal, changed]);
          try {
            if (!sandboxWanted || sandboxBlocked) {
              await stopSandbox();
              await racePromiseWithAbortSignal(new Promise<never>(() => {}), current);
            }
            if (sandboxClaim) {
              const reason = await racePromiseWithAbortSignal(sandboxClaim.exited, current);
              await stopSandbox();
              current.throwIfAborted();
              params.logTailscale.warn(
                `Tailscale sandbox route claim exited (${reason}); recovering the sandbox separately`,
              );
            }
            await retryRouteClaim(reclaim, current, (error) =>
              params.logTailscale.warn(
                `Tailscale sandbox recovery failed; retrying: ${formatErrorMessage(error)}`,
              ),
            );
          } catch (error) {
            if (error instanceof AggregateError || sandboxSignal.aborted) {
              throw error;
            }
            if (changed.aborted) {
              sandboxBlocked = false;
              continue;
            }
            sandboxBlocked = true;
            params.logTailscale.warn(
              `Tailscale sandbox route unavailable; the Gateway route is unchanged: ${formatErrorMessage(error)}`,
            );
          }
        }
      };
      return { claim, clearPublishedOrigin, recoverSandbox, stopSandbox, stop };
    } catch (err) {
      clearPublishedOrigin?.();
      try {
        await stop();
      } catch (cleanupError) {
        throw new AggregateError(
          [err, cleanupError],
          "Tailscale exposure startup and cleanup failed",
          { cause: cleanupError },
        );
      }
      if (!(err instanceof AggregateError)) {
        signal?.throwIfAborted();
      }
      throw err;
    }
  };

  let route: Awaited<ReturnType<typeof claimRoute>>;
  try {
    route = await claimRoute(params.signal);
  } catch (err) {
    if (params.tailscaleMode === "serve" && err instanceof TailscaleServeDisabledError) {
      params.logTailscale.warn(
        "Tailscale Serve is not enabled on this tailnet. The authenticated local Gateway remains available on loopback; remote access is unavailable. Restore the intended tailnet Serve policy and restart the Gateway.",
      );
      return null;
    }
    if (params.tailscaleMode === "serve" && err instanceof TailscaleServePathPermissionError) {
      params.logTailscale.warn(
        `Tailscale Serve failed because an existing path or Unix socket handler requires root/sudo operator privileges (${err.message}). The authenticated local Gateway remains available on loopback; remote access is unavailable until the foreign path handler is removed or converted to a proxy and the Gateway is restarted.`,
      );
      return null;
    }
    params.logTailscale.warn(`${params.tailscaleMode} failed: ${formatErrorMessage(err)}`);
    throw err;
  }

  const releaseSandboxReconciler = registerTailscaleSandboxReconciler((wanted) => {
    if (wanted === sandboxWanted) {
      return;
    }
    sandboxWanted = wanted;
    const previous = sandboxChange;
    sandboxChange = new AbortController();
    previous.abort();
  });
  const recoveryAbort = new AbortController();
  const recoverySignal = recoveryAbort.signal;
  let recoveryFailure: AggregateError | undefined;
  const recovery = (async () => {
    while (!recoverySignal.aborted) {
      const current = route;
      const gatewayExited = new AbortController();
      const gatewayExit = current.claim.exited.then((reason) => {
        gatewayExited.abort();
        return reason;
      });
      const sandboxSignal = AbortSignal.any([gatewayExited.signal, recoverySignal]);
      const sandboxRecovery = current.recoverSandbox(sandboxSignal).catch((error: unknown) => {
        if (error instanceof AggregateError) {
          recoveryFailure = error;
        }
        if (!sandboxSignal.aborted || error instanceof AggregateError) {
          params.logTailscale.warn(
            `Tailscale sandbox recovery stopped: ${formatErrorMessage(error)}`,
          );
        }
      });
      let reason: string;
      try {
        reason = await racePromiseWithAbortSignal(gatewayExit, recoverySignal);
        recoverySignal.throwIfAborted();
        current.clearPublishedOrigin?.();
      } finally {
        await sandboxRecovery;
      }
      recoverySignal.throwIfAborted();
      await current.stopSandbox();
      recoverySignal.throwIfAborted();
      if (recoveryFailure) {
        throw recoveryFailure;
      }
      params.logTailscale.warn(
        `${effectiveMode} route claim exited (${reason}); recovering managed Tailscale ingress`,
      );
      route = await retryRouteClaim(claimRoute, recoverySignal, (error) =>
        params.logTailscale.warn(
          `${effectiveMode} recovery failed; retrying: ${formatErrorMessage(error)}`,
        ),
      );
    }
  })().catch((error: unknown) => {
    if (error instanceof AggregateError) {
      recoveryFailure = error;
    }
    if (!recoverySignal.aborted || recoveryFailure) {
      params.logTailscale.warn(`${effectiveMode} recovery stopped: ${formatErrorMessage(error)}`);
    }
  });
  return async () => {
    releaseSandboxReconciler();
    recoveryAbort.abort();
    route.clearPublishedOrigin?.();
    await recovery;
    route.clearPublishedOrigin?.();
    await route.stop();
    if (recoveryFailure) {
      throw recoveryFailure;
    }
  };
}
