import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveConfigPath, resolveGatewayPort } from "../../config/paths.js";
import { createConfiguredGatewayLocalProbe } from "../../gateway/local-http-probe.js";
import { readGatewayOwnerLeaseFromDatabase } from "../../infra/gateway-owner-lease.read.js";
import { resolveOcmUpdateManager } from "../../infra/ocm-update-client.js";
import { withUpdateRunRead } from "../../infra/update-run-read-admission.js";
import { readActiveUpdateRun } from "../../infra/update-run-read.kernel.js";
import { resolveGatewayLocalPortOverride } from "../gateway-port-option.js";
import { parseTimeoutMsWithFallback } from "../parse-timeout.js";
import { readDaemonStatusConfig } from "./status.config.js";
import type { GatewayRpcOpts } from "./types.js";

/** The listener and the update owner must describe the same local profile. */
export async function isGatewayPollReady(
  opts: GatewayRpcOpts,
  signal?: AbortSignal,
): Promise<boolean> {
  if (opts.url || process.env.OPENCLAW_GATEWAY_URL) {
    return false;
  }
  const { cfg, summary } = await readDaemonStatusConfig({
    env: process.env,
    configPath: resolveConfigPath(),
  });
  if (!summary.valid || cfg.gateway?.mode === "remote") {
    return false;
  }
  const port = resolveGatewayLocalPortOverride(opts) ?? resolveGatewayPort(cfg);
  const response = await createConfiguredGatewayLocalProbe(cfg).requestHttp({
    host: "127.0.0.1",
    pathname: "/readyz",
    port,
    timeoutMs: parseTimeoutMsWithFallback(opts.timeout, 3_000, { invalidType: "error" }),
    signal,
  });
  if (response?.statusCode !== 200 || asOptionalRecord(JSON.parse(response.body))?.ready !== true) {
    return false;
  }
  const manager = await resolveOcmUpdateManager();
  if (manager && (await manager.status())?.status === "running") {
    return false;
  }
  signal?.throwIfAborted();
  // A listening port alone might belong to another profile. Read its ownership
  // and the active run on one current connection without copying update history.
  return (
    withUpdateRunRead(
      ({ db }) =>
        readGatewayOwnerLeaseFromDatabase(db, port)?.state === "live" && !readActiveUpdateRun(db),
      { allowNativeRead: true },
    ) === true
  );
}
