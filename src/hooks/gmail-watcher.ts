import process from "node:process";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { computeBackoff, sleepWithAbort } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { GatewayScheduler, GatewaySchedulerScope } from "../infra/gateway-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { formatCommandResult } from "../process/command-error.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { signalProcessTree } from "../process/kill-tree.js";
import {
  closeOwnedStdioProcess,
  createCoreOwnedStdioProcess,
  OwnedStdioCleanupError,
  type OwnedStdioProcess,
} from "../process/owned-stdio.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { hasBinary } from "../skills/loading/config.js";
import { inspectGog, type GogInspection } from "./gmail-gog.js";
import { ensureTailscaleEndpoint } from "./gmail-setup-utils.js";
import {
  buildGogWatchServeLogArgs,
  buildGogWatchServeArgs,
  buildGogWatchStartArgs,
  type GmailHookRuntimeConfig,
  type GmailTokenTransport,
  GMAIL_INSECURE_TOKEN_ARGS_WARNING,
  GMAIL_WATCH_PUSH_TOKEN_ENV,
  GMAIL_WATCH_HOOK_TOKEN_ENV,
  resolveGogServeInvocation,
  resolveGmailHookRuntimeConfig,
} from "./gmail.js";

const log = createSubsystemLogger("gmail-watcher");
const GMAIL_WATCHER_STDERR_TAIL_CHARS = 512;
const GMAIL_BIND_RETRY_LIMIT = 3;
const GMAIL_BIND_BACKOFF = { initialMs: 5_000, maxMs: 20_000, factor: 2, jitter: 0 };
const GMAIL_RESPAWN_DELAY_MS = 5_000;
const GMAIL_STOP_GRACE_MS = 3_000;

let gogServe: { stop: () => Promise<void> } | undefined;
let renewalScope: GatewaySchedulerScope | undefined;
let currentConfig: GmailHookRuntimeConfig | null = null;

async function startGmailWatch(
  cfg: Pick<GmailHookRuntimeConfig, "account" | "label" | "topic">,
  executable: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  const invocation = resolveGogServeInvocation(buildGogWatchStartArgs(cfg), executable);
  try {
    const result = await runCommandWithTimeout([invocation.command, ...invocation.args], {
      timeoutMs: 120_000,
      signal: options.signal,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    if (result.code !== 0) {
      log.error(formatCommandResult("gog gmail watch start", result));
      return false;
    }
    log.info(`watch started for ${cfg.account}`);
    return true;
  } catch (err) {
    log.error(`watch start error: ${String(err)}`);
    return false;
  }
}

function launchGogServe(
  cfg: GmailHookRuntimeConfig,
  executable: string,
  transport: GmailTokenTransport,
  signal: AbortSignal,
): Promise<OwnedStdioProcess> {
  log.info(`starting gog ${buildGogWatchServeLogArgs(cfg, transport).join(" ")}`);
  const invocation = resolveGogServeInvocation(buildGogWatchServeArgs(cfg, transport), executable);
  return createCoreOwnedStdioProcess({
    argv: [invocation.command, ...invocation.args],
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    env: {
      ...process.env,
      ...(transport === "env"
        ? {
            [GMAIL_WATCH_PUSH_TOKEN_ENV]: cfg.pushToken,
            [GMAIL_WATCH_HOOK_TOKEN_ENV]: cfg.hookToken,
          }
        : {}),
    },
    exactEnv: true,
    abortSignal: signal,
    terminateOnHostLoss: true,
    allowProcessGroupFallback: true,
  });
}

async function runGogServe(child: OwnedStdioProcess, port: number, signal: AbortSignal) {
  let addressInUse = false;
  let stderrTail = "";
  child.onStdout((chunk) => {
    const line = chunk.trim();
    if (line) {
      log.info(`[gog] ${line}`);
    }
  });
  child.onStderr((chunk) => {
    const combined = stderrTail + chunk;
    addressInUse ||= /address already in use|EADDRINUSE/i.test(combined);
    stderrTail = combined.slice(-GMAIL_WATCHER_STDERR_TAIL_CHARS);
    const line = chunk.trim();
    if (line) {
      log.warn(`[gog] ${line}`);
    }
  });
  child.onError((err, source) => {
    if (source !== "stdin") {
      log.error(`gog ${source} error: ${String(err)}`);
    }
  });
  child.stdin?.end();

  const exited = child.wait().catch(() => undefined);
  const finished = createDeferredCore();
  const finish = () => finished.resolve();
  let running = true;
  const finishExited = () => {
    running = false;
    finish();
  };
  child.onExit(finishExited);
  void exited.then(finishExited);
  signal.addEventListener("abort", finish, { once: true });
  if (signal.aborted) {
    finish();
  }
  await finished.promise;
  signal.removeEventListener("abort", finish);

  if (process.platform === "win32" && running && child.pid !== undefined) {
    signalProcessTree(child.pid, "SIGTERM");
  } else {
    child.kill("SIGTERM");
  }
  await settlesWithin(
    Promise.allSettled([exited, child.waitForExtinction?.()]),
    GMAIL_STOP_GRACE_MS,
  );
  let unconfirmed: string | undefined;
  try {
    await closeOwnedStdioProcess(child, { force: true });
    const cleanup = await child.waitForExtinction?.();
    if (cleanup?.status === "uncertain") {
      unconfirmed = cleanup.reason;
    }
  } catch (err) {
    unconfirmed = formatErrorMessage(err);
  }
  if (unconfirmed !== undefined) {
    log.warn(
      `gog process cleanup could not be confirmed: ${unconfirmed}. ` +
        `If port ${port} stays in use, stop the leftover gog process and restart the Gmail watcher.`,
    );
  }
  return { addressInUse, exit: await exited };
}

async function superviseGogServe(
  firstChild: OwnedStdioProcess,
  relaunch: () => Promise<OwnedStdioProcess>,
  port: number,
  signal: AbortSignal,
): Promise<void> {
  let child = firstChild;
  let bindRetries = 0;
  for (;;) {
    const { addressInUse, exit } = await runGogServe(child, port, signal);
    if (signal.aborted) {
      return;
    }
    if (addressInUse && bindRetries >= GMAIL_BIND_RETRY_LIMIT) {
      log.error(
        `gog serve failed to bind after ${GMAIL_BIND_RETRY_LIMIT} retries (address already in use); stopping restarts. ` +
          "Stop the other process and restart the Gmail watcher, or set OPENCLAW_SKIP_GMAIL_WATCHER=1 if it is managed separately.",
      );
      return;
    }
    bindRetries = addressInUse ? bindRetries + 1 : 0;
    const delayMs = addressInUse
      ? computeBackoff(GMAIL_BIND_BACKOFF, bindRetries)
      : GMAIL_RESPAWN_DELAY_MS;
    log.warn(
      addressInUse
        ? `gog serve failed to bind (address already in use); retry ${bindRetries}/${GMAIL_BIND_RETRY_LIMIT} in ${delayMs / 1000}s`
        : `gog exited (code=${exit?.code ?? null}, signal=${exit?.signal ?? null}); restarting in ${delayMs / 1000}s`,
    );
    await sleepWithAbort(delayMs, signal);
    child = await relaunch();
  }
}

function startGogServe(
  cfg: GmailHookRuntimeConfig,
  executable: string,
  transport: GmailTokenTransport,
  startupSignal?: AbortSignal,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const launch = (launchSignal: AbortSignal) =>
    launchGogServe(cfg, executable, transport, launchSignal);
  const launched = launch(startupSignal ? AbortSignal.any([signal, startupSignal]) : signal);
  const done = launched.then(
    (child) =>
      superviseGogServe(child, () => launch(signal), cfg.serve.port, signal).catch(
        (err: unknown) => {
          if (!signal.aborted || err instanceof OwnedStdioCleanupError) {
            log.error(`gog process error: ${String(err)}`);
          }
        },
      ),
    () => {},
  );
  return {
    launched,
    stop: () => {
      controller.abort();
      return done;
    },
  };
}

async function stopWatcherResources(onProcessStop?: () => void): Promise<void> {
  const renewal = renewalScope;
  const serve = gogServe;
  gogServe = undefined;
  if (serve) {
    onProcessStop?.();
  }
  const serveStopped = serve?.stop();
  await renewal?.stop();
  if (renewalScope === renewal) {
    renewalScope = undefined;
  }
  await serveStopped;
}

type GmailWatcherStartResult = {
  started: boolean;
  reason?: string;
};

type GmailWatcherStartOptions = {
  signal?: AbortSignal;
  scheduler: GatewayScheduler;
  prepareGog?: (inspection: GogInspection, signal?: AbortSignal) => Promise<GogInspection>;
};

function cancelledGmailWatcherStart(
  expectedConfig: GmailHookRuntimeConfig,
): GmailWatcherStartResult {
  if (currentConfig === expectedConfig) {
    currentConfig = null;
  }
  return { started: false, reason: "startup cancelled" };
}

export async function startGmailWatcher(
  cfg: OpenClawConfig,
  options: GmailWatcherStartOptions,
): Promise<GmailWatcherStartResult> {
  if (!cfg.hooks?.enabled) {
    return { started: false, reason: "hooks not enabled" };
  }

  if (!cfg.hooks?.gmail?.account) {
    return { started: false, reason: "no gmail account configured" };
  }

  if (!hasBinary("gog")) {
    return { started: false, reason: "gog binary not found" };
  }

  const resolved = resolveGmailHookRuntimeConfig(cfg, {});
  if (!resolved.ok) {
    return { started: false, reason: resolved.error };
  }

  return startGmailWatcherService(resolved.value, options);
}

export async function startGmailWatcherService(
  runtimeConfig: GmailHookRuntimeConfig,
  options: GmailWatcherStartOptions,
): Promise<GmailWatcherStartResult> {
  if (options.signal?.aborted) {
    return cancelledGmailWatcherStart(runtimeConfig);
  }
  currentConfig = runtimeConfig;

  if (gogServe || renewalScope) {
    await stopWatcherResources();
  }

  let inspection: GogInspection;
  try {
    inspection = await inspectGog({ signal: options.signal });
    if (currentConfig !== runtimeConfig || options.signal?.aborted) {
      return cancelledGmailWatcherStart(runtimeConfig);
    }
    if (inspection.support !== "supported" && options.prepareGog) {
      inspection = await options.prepareGog(inspection, options.signal);
    }
  } catch (err) {
    if (options.signal?.aborted || currentConfig !== runtimeConfig) {
      return cancelledGmailWatcherStart(runtimeConfig);
    }
    throw err;
  }
  if (currentConfig !== runtimeConfig || options.signal?.aborted) {
    return cancelledGmailWatcherStart(runtimeConfig);
  }
  const executable = inspection.executable;
  if (!executable) {
    currentConfig = null;
    return { started: false, reason: "gog binary not found; install Gog and restart the watcher" };
  }
  const transport: GmailTokenTransport = inspection.support === "supported" ? "env" : "legacy-argv";

  if (runtimeConfig.tailscale.mode !== "off") {
    try {
      await ensureTailscaleEndpoint({
        mode: runtimeConfig.tailscale.mode,
        path: runtimeConfig.tailscale.path,
        port: runtimeConfig.serve.port,
        signal: options.signal,
        target: runtimeConfig.tailscale.target,
      });
      log.info(
        `tailscale ${runtimeConfig.tailscale.mode} configured for port ${runtimeConfig.serve.port}`,
      );
      if (options.signal?.aborted || currentConfig !== runtimeConfig) {
        return cancelledGmailWatcherStart(runtimeConfig);
      }
    } catch (err) {
      if (options.signal?.aborted) {
        return cancelledGmailWatcherStart(runtimeConfig);
      }
      log.error(`tailscale setup failed: ${String(err)}`);
      return {
        started: false,
        reason: `tailscale setup failed: ${String(err)}`,
      };
    }
  }

  const watchStarted = await startGmailWatch(runtimeConfig, executable, { signal: options.signal });
  if (options.signal?.aborted || currentConfig !== runtimeConfig) {
    return cancelledGmailWatcherStart(runtimeConfig);
  }
  if (!watchStarted) {
    log.warn("gmail watch start failed, but continuing with serve");
  }

  if (transport === "legacy-argv") {
    log.warn(
      `${inspection.support === "indeterminate" ? "Could not verify Gog token environment support. " : "Selected Gog lacks token environment support. "}${GMAIL_INSECURE_TOKEN_ARGS_WARNING}`,
    );
  }
  const serve = startGogServe(runtimeConfig, executable, transport, options.signal);
  gogServe = serve;
  try {
    await serve.launched;
  } catch (err) {
    const cancelled = gogServe !== serve || options.signal?.aborted;
    if (!cancelled || err instanceof OwnedStdioCleanupError) {
      throw err;
    }
  }
  if (gogServe !== serve || options.signal?.aborted) {
    await serve.stop();
    return cancelledGmailWatcherStart(runtimeConfig);
  }
  const renewMs = runtimeConfig.renewEveryMinutes * 60_000;
  const renewal = options.scheduler.scope();
  renewalScope = renewal;
  renewal.schedule({
    id: "gmail-watch-renewal",
    delayMs: renewMs,
    everyMs: renewMs,
    run: () => startGmailWatch(runtimeConfig, executable, { signal: renewal.signal }),
  });

  log.info(
    `gmail watcher started for ${runtimeConfig.account} (renew every ${runtimeConfig.renewEveryMinutes}m)`,
  );

  return { started: true };
}

export async function stopGmailWatcher(): Promise<void> {
  await stopWatcherResources(() => log.info("stopping gmail watcher"));

  currentConfig = null;
  log.info("gmail watcher stopped");
}
