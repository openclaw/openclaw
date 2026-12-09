import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveConfigPath, resolveGatewayPort } from "../../config/paths.js";
import { createConfiguredGatewayLocalProbe } from "../../gateway/local-http-probe.js";
import { resolveOcmUpdateManager } from "../../infra/ocm-update-client.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { resolveGatewayLocalPortOverride } from "../gateway-port-option.js";
import { parseTimeoutMsWithFallback } from "../parse-timeout.js";
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";
import { readDaemonStatusConfig } from "./status.config.js";
import type { GatewayRpcOpts } from "./types.js";

export async function isGatewayPollReady(
  opts: GatewayRpcOpts,
  signal?: AbortSignal,
  prepare?: () => Promise<unknown>,
): Promise<boolean> {
  if (opts.url || process.env.OPENCLAW_GATEWAY_URL) {
    return false;
  }
  const deadline = createGatewayRestartDeadline({
    timeoutMs: parseTimeoutMsWithFallback(opts.timeout, 3_000, { invalidType: "error" }),
    signal,
  });
  try {
    if (prepare) {
      await deadline.read("database engine selection", prepare);
    }
    const { cfg, summary } = await deadline.read("configuration", () =>
      readDaemonStatusConfig({
        env: process.env,
        configPath: resolveConfigPath(),
        signal: deadline.signal,
      }),
    );
    if (!summary.valid || cfg.gateway?.mode === "remote") {
      return false;
    }
    const port = resolveGatewayLocalPortOverride(opts) ?? resolveGatewayPort(cfg);
    const response = await deadline.read("HTTP readiness", () =>
      createConfiguredGatewayLocalProbe(cfg).requestHttp({
        host: "127.0.0.1",
        pathname: "/readyz",
        port,
        timeoutMs: Math.ceil(deadline.remainingMs()),
        signal: deadline.signal,
      }),
    );
    if (
      response?.statusCode !== 200 ||
      asOptionalRecord(JSON.parse(response.body))?.ready !== true
    ) {
      return false;
    }
    const manager = await deadline.read("OCM capabilities", () =>
      resolveOcmUpdateManager(deadline.signal),
    );
    if (
      manager &&
      (await deadline.read("OCM status", () => manager.status()))?.status === "running"
    ) {
      return false;
    }
    const state = await deadline.read("local state", () =>
      executeExistingOpenClawStateRead(
        {},
        { type: "gateway.pollReady", port },
        { live: true, signal: deadline.signal, snapshotPreparation: "awaited" },
      ),
    );
    return state?.ready === true;
  } finally {
    deadline.dispose();
  }
}
