import { colorize, isRich, theme } from "../../../packages/terminal-core/src/theme.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { formatCliJsonFailure } from "../failure-output.js";
import { resolveGatewayLocalPortOverride } from "../gateway-port-option.js";
import { parseTimeoutMsWithFallback } from "../parse-timeout.js";
import { POLL_READY_USAGE, validPollReadyNumbers } from "./poll-ready-options.js";
import { DEFAULT_RESTART_HEALTH_TIMEOUT_MS } from "./restart-health.constants.js";
import type { gatherDaemonStatus } from "./status.gather.js";
import type { DaemonStatusOptions } from "./types.js";

export function failDaemonStatus(
  opts: Pick<DaemonStatusOptions, "json">,
  message: string,
  code = 1,
): void {
  if (opts.json) {
    defaultRuntime.writeJson(formatCliJsonFailure(message));
  } else {
    defaultRuntime.error(colorize(isRich(), theme.error, message));
  }
  defaultRuntime.exit(code);
}

/** Run Gateway status diagnostics and apply --require-rpc exit behavior. */
export async function runDaemonStatus(opts: DaemonStatusOptions) {
  if (opts.requireReady) {
    if (
      !opts.probe ||
      opts.requireRpc ||
      opts.runtimeIntentOnly ||
      opts.deep ||
      opts.json ||
      opts.rpc.url !== undefined ||
      opts.rpc.token !== undefined ||
      opts.rpc.password !== undefined ||
      !validPollReadyNumbers(opts.rpc.port, opts.rpc.timeout)
    ) {
      failDaemonStatus(opts, POLL_READY_USAGE, 2);
      return;
    }
    const ready = await import("./status.poll-ready.js")
      .then(({ isGatewayPollReady }) =>
        isGatewayPollReady(opts.rpc, getAsyncWorkSignal(), async () => {
          const { prepareCliDatabaseEngine } = await import("../database-engine-selection.js");
          await prepareCliDatabaseEngine(["node", "openclaw", "gateway", "status"]);
        }),
      )
      .catch(() => false);
    defaultRuntime.writeStdout(ready ? "ready" : "not-ready");
    if (!ready) {
      defaultRuntime.exit(1);
    }
    return;
  }
  if (opts.runtimeIntentOnly && opts.requireRpc) {
    failDaemonStatus(
      opts,
      "Gateway status failed: --runtime-intent-only cannot be combined with --require-rpc.",
    );
    return;
  }
  if (opts.requireRpc && !opts.probe) {
    failDaemonStatus(
      opts,
      "Gateway status failed: --require-rpc needs checking enabled. Remove --no-probe or drop --require-rpc.",
    );
    return;
  }

  let status: Awaited<ReturnType<typeof gatherDaemonStatus>>;
  const signal = getAsyncWorkSignal();
  try {
    signal?.throwIfAborted();
    if (opts.runtimeIntentOnly) {
      const [{ readDaemonServiceStatus }, { projectDaemonRuntimeStatus }] = await Promise.all([
        import("./status.service.js"),
        import("./status.projection.js"),
      ]);
      const { service, state } = await readDaemonServiceStatus({ env: process.env });
      const projection = await projectDaemonRuntimeStatus({ deep: true, service, state });
      signal?.throwIfAborted();
      defaultRuntime.writeJson({ cli: projection.cli, service: projection.runtimeIntent });
      return;
    }
    const [{ gatherDaemonStatus }, { printDaemonStatus }] = await Promise.all([
      import("./status.gather.js"),
      import("./status.print.js"),
    ]);
    const deadlineMs = opts.requireRpc
      ? performance.now() +
        parseTimeoutMsWithFallback(opts.rpc.timeout, DEFAULT_RESTART_HEALTH_TIMEOUT_MS, {
          invalidType: "error",
        })
      : undefined;
    const statusOptions = {
      rpc: opts.rpc,
      probe: opts.probe,
      requireRpc: opts.requireRpc,
      signal,
      deep: opts.deep === true,
    };
    status = await gatherDaemonStatus(statusOptions);
    if (deadlineMs !== undefined && !status.rpc?.ok && deadlineMs > performance.now()) {
      const { waitForGatewayDiagnosticReadiness } = await import("./diagnostic-readiness.js");
      const readiness = await waitForGatewayDiagnosticReadiness({
        ...opts.rpc,
        localPortOverride: status.gateway?.port ?? resolveGatewayLocalPortOverride(opts.rpc),
        timeoutMs: Math.ceil(deadlineMs - performance.now()),
        deadlineMs,
        signal,
      });
      signal?.throwIfAborted();
      const remainingMs = Math.ceil(deadlineMs - performance.now());
      if (readiness && remainingMs > 0) {
        status = await gatherDaemonStatus({
          ...statusOptions,
          rpc: { ...opts.rpc, timeout: String(remainingMs) },
        });
      }
    }
    if (opts.deep && status.pluginVersionDrift) {
      const { resolvePluginVersionDriftTargets } =
        await import("../../plugins/plugin-version-drift.js");
      status.pluginVersionDrift = await resolvePluginVersionDriftTargets(status.pluginVersionDrift);
    }
    signal?.throwIfAborted();
    printDaemonStatus(status, { json: opts.json, deep: opts.deep === true });
  } catch (err) {
    if (
      signal?.aborted &&
      (err === signal.reason || (err instanceof Error && err.cause === signal.reason))
    ) {
      return;
    }
    failDaemonStatus(opts, `Gateway status failed: ${formatErrorMessage(err)}`);
    return;
  }

  if (opts.requireRpc && !status.rpc?.ok) {
    defaultRuntime.exit(1);
  }
}
