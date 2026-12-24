import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { waitForBrowserStartup } from "../sdk-node-runtime.js";
import {
  assertChromeMcpCdpTransportAllowed,
  resolveCdpReachabilityPolicy,
} from "./cdp-reachability-policy.js";
import {
  CHROME_MCP_ATTACH_READY_POLL_MS,
  CHROME_MCP_ATTACH_READY_WINDOW_MS,
  MANAGED_CDP_READY_HTTP_TIMEOUT_MS,
  PROFILE_ATTACH_RETRY_TIMEOUT_MS,
  resolveCdpReachabilityTimeouts,
} from "./cdp-timeouts.js";
import {
  appendCdpPath,
  classifyCdpFailure,
  fetchJson,
  normalizeCdpHttpBaseForJsonEndpoints,
  redactCdpUrl,
  type CdpBlockReason,
  type CdpFailureClassification,
} from "./cdp.helpers.js";
import { getChromeMcpModule } from "./chrome-mcp.runtime.js";
import {
  type ChromeCdpDiagnostic,
  diagnoseChromeCdp,
  formatChromeCdpDiagnostic,
  isTerminalDnsResolutionMessage,
} from "./chrome.diagnostics.js";
import {
  inspectLocalChromeHeadlessMode,
  isChromeCdpOwnedByPid,
  isChromeCdpReady,
  isChromeReachable,
  launchOpenClawChrome,
  ManagedChromeCleanupError,
  type RunningChrome,
  stopOpenClawChrome,
} from "./chrome.js";
import { isLocalManagedProfile, type ResolvedBrowserProfile } from "./config.js";
import { BROWSER_STARTUP_TIMEOUT_MS } from "./constants.js";
import { BROWSER_ERROR_REASONS, BrowserProfileUnavailableError } from "./errors.js";
import { getExtensionRelayModule } from "./extension-relay.runtime.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { noteBrowserPageAccess } from "./request-scope.js";
import { CDP_READY_AFTER_LAUNCH_POLL_MS } from "./server-context.constants.js";
import {
  assertProfileLifecycleContext,
  beginProfileTransition,
  enqueueProfileStart,
  getProfileLifecycle,
  isProfileOperationCurrent,
  isProfileRestartRequiredError,
  isWithinProfileOperationLease,
  prepareAddressWarmupForStart,
  ProfileRestartRequiredError,
  registerProfileHandle,
  releaseProfileHandle,
  scheduleAddressWarmupExpiry,
  withProfileOperationLease,
  waitForProfileOperation,
} from "./server-context.lifecycle.js";
import type {
  BrowserServerState,
  ContextOptions,
  ProfileContext,
  ProfileRuntimeState,
} from "./server-context.types.js";

type AvailabilityDeps = {
  opts: ContextOptions;
  profile: ResolvedBrowserProfile;
  state: () => BrowserServerState;
  runtime: ProfileRuntimeState;
};

type AvailabilityOps = Pick<
  ProfileContext,
  | "isHttpReachable"
  | "isTransportAvailable"
  | "isReachable"
  | "ensureBrowserAvailable"
  | "stopRunningBrowser"
>;

type BrowserEnsureOptions = NonNullable<Parameters<ProfileContext["ensureBrowserAvailable"]>[0]>;

const MANAGED_LAUNCH_FAILURE_THRESHOLD = 3;
const MANAGED_LAUNCH_COOLDOWN_BASE_MS = 30_000;
const MANAGED_LAUNCH_COOLDOWN_MAX_MS = 5 * 60_000;

function formatLocalPortOwnershipHint(profile: ResolvedBrowserProfile): string {
  const resetHint =
    `If OpenClaw should own this local profile, run action=reset-profile profile=${profile.name} ` +
    "to stop the conflicting process.";
  if (!profile.cdpIsLoopback) {
    return resetHint;
  }
  return (
    `${resetHint} If this port is an externally managed CDP service such as Browserless, ` +
    `set browser.profiles.${profile.name}.attachOnly=true so OpenClaw attaches without trying ` +
    "to manage the local process. For Browserless Docker, set EXTERNAL to the same WebSocket " +
    "endpoint OpenClaw can reach via browser.profiles.<name>.cdpUrl."
  );
}

function recordManagedLaunchFailure(profileState: ProfileRuntimeState, err: unknown): void {
  const previous = profileState.managedLaunchFailure;
  const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
  const exponent = Math.max(0, consecutiveFailures - MANAGED_LAUNCH_FAILURE_THRESHOLD);
  const cooldownMs =
    consecutiveFailures >= MANAGED_LAUNCH_FAILURE_THRESHOLD
      ? Math.min(MANAGED_LAUNCH_COOLDOWN_MAX_MS, MANAGED_LAUNCH_COOLDOWN_BASE_MS * 2 ** exponent)
      : 0;
  const now = performance.now();
  profileState.managedLaunchFailure = {
    consecutiveFailures,
    ...(cooldownMs > 0 ? { cooldownUntil: now + cooldownMs } : {}),
    lastError:
      (err instanceof Error ? err.message : String(err)).trim() || "unknown browser launch failure",
  };
}

function assertManagedLaunchNotCoolingDown(profileName: string, profileState: ProfileRuntimeState) {
  const failure = profileState.managedLaunchFailure;
  if (!failure || failure.consecutiveFailures < MANAGED_LAUNCH_FAILURE_THRESHOLD) {
    return;
  }
  const cooldownUntil = failure.cooldownUntil ?? 0;
  const remainingMs = cooldownUntil - performance.now();
  if (remainingMs <= 0) {
    return;
  }
  const retrySeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  throw new BrowserProfileUnavailableError(
    `Browser launch for profile "${profileName}" is cooling down after ${failure.consecutiveFailures} consecutive managed Chrome launch failures. ` +
      `Retry in ${retrySeconds}s after fixing Chrome startup, or set browser.enabled=false if the browser tool is not needed. ` +
      `Last error: ${failure.lastError}`,
  );
}

export async function resolveProfileHeadless(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
) {
  if (profile.driver === "extension") {
    return profile.headless;
  }
  const runtime = state.profiles.get(profile.name);
  return runtime?.running?.headless ?? (await runtime?.externalBrowserMode?.headless);
}

export function createProfileAvailability({
  opts,
  profile,
  state,
  runtime,
}: AvailabilityDeps): AvailabilityOps {
  const actor = getProfileLifecycle(runtime);
  const managed = isLocalManagedProfile(profile);
  const attachOnlyCdp = profile.attachOnly && profile.driver === "openclaw";
  const redactedProfileCdpUrl = redactCdpUrl(profile.cdpUrl) ?? profile.cdpUrl;
  const capabilities = getBrowserProfileCapabilities(profile);
  const resolveTimeouts = (timeoutMs: number | undefined) =>
    resolveCdpReachabilityTimeouts({
      profileIsLoopback: profile.cdpIsLoopback,
      attachOnly: profile.attachOnly,
      timeoutMs:
        timeoutMs ??
        (runtime.running && capabilities.mode === "local-managed"
          ? MANAGED_CDP_READY_HTTP_TIMEOUT_MS
          : undefined),
      remoteHttpTimeoutMs: state().resolved.remoteCdpTimeoutMs,
      remoteHandshakeTimeoutMs: state().resolved.remoteCdpHandshakeTimeoutMs,
    });

  const getCdpReachabilityPolicy = () =>
    resolveCdpReachabilityPolicy(profile, state().resolved.ssrfPolicy);
  const isCdpBlockedByPolicyDiagnostic = (diagnostic: ChromeCdpDiagnostic): boolean =>
    !diagnostic.ok &&
    (diagnostic.code === "ssrf_blocked" || diagnostic.code === "websocket_ssrf_blocked");
  const describeCdpDiagnostic = async (
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<ChromeCdpDiagnostic> => {
    const { httpTimeoutMs, wsTimeoutMs } = resolveTimeouts(timeoutMs);
    return await diagnoseChromeCdp(
      profile.cdpUrl,
      httpTimeoutMs,
      wsTimeoutMs,
      getCdpReachabilityPolicy(),
      signal,
    );
  };
  const formatPolicyRemedy = (reason: CdpBlockReason): string => {
    if (reason === "blocklist") {
      return (
        `The hostname matches browser.ssrfPolicy.blockedHostnames. Remove it from that list ` +
        "if this endpoint is trusted."
      );
    }
    if (reason === "allowlist") {
      return (
        "The hostname is denied by a hostname allowlist on this OpenClaw install. " +
        "Review the gateway hostname allowlist policy for this endpoint."
      );
    }
    if (reason === "authority-change") {
      return (
        `Chrome advertises a debugger endpoint with a different authority than the configured ` +
        `cdpUrl. Point browser.profiles.${profile.name}.cdpUrl at the endpoint Chrome actually ` +
        "advertises, or allow the discovered authority change via browser.ssrfPolicy."
      );
    }
    return (
      `Add the host to browser.ssrfPolicy.allowedHostnames, ` +
      "or set browser.ssrfPolicy.dangerouslyAllowPrivateNetwork=true if this network is trusted. " +
      "See https://docs.openclaw.ai/tools/browser/configuration#ssrf-policy."
    );
  };
  const policyPhaseText = (diagnostic: ChromeCdpDiagnostic): string =>
    !diagnostic.ok && diagnostic.code === "websocket_ssrf_blocked"
      ? "Chrome advertised a debugger endpoint that the browser SSRF policy rejected " +
        "before any debugger connection. "
      : "The endpoint was not contacted. ";
  const throwRemoteCdpHttpUnavailable = (
    recorded?: ChromeCdpDiagnostic,
  ): BrowserProfileUnavailableError => {
    const diagnostic = recorded;
    if (diagnostic && !diagnostic.ok && isCdpBlockedByPolicyDiagnostic(diagnostic)) {
      const reason =
        diagnostic.policyReason ??
        (runtime.cdpFailure?.kind === "policy-blocked" ? runtime.cdpFailure.reason : "private");
      return new BrowserProfileUnavailableError(
        `Remote CDP for profile "${profile.name}" is blocked by the browser SSRF policy at ${redactedProfileCdpUrl}. ` +
          policyPhaseText(diagnostic) +
          formatPolicyRemedy(reason),
      );
    }
    if (diagnostic && !diagnostic.ok && diagnostic.code === "dns_resolution_failed") {
      return new BrowserProfileUnavailableError(
        `Remote CDP for profile "${profile.name}" could not resolve its CDP hostname: ${redactedProfileCdpUrl}. ` +
          `Check DNS for the CDP host. ${formatChromeCdpDiagnostic(diagnostic)}`,
      );
    }
    return new BrowserProfileUnavailableError(
      `Remote CDP for profile "${profile.name}" is not reachable at ${redactedProfileCdpUrl}.` +
        (diagnostic && !diagnostic.ok ? ` ${formatChromeCdpDiagnostic(diagnostic)}` : ""),
    );
  };
  const recordCdpFailureClassification = (classification: CdpFailureClassification): void => {
    if (classification.kind === "other") {
      runtime.cdpFailure = undefined;
      return;
    }
    runtime.cdpFailure = classification;
  };
  const recordCdpFailureDiagnostic = (diagnostic: ChromeCdpDiagnostic): void => {
    if (diagnostic.ok) {
      runtime.cdpFailure = undefined;
      return;
    }
    if (diagnostic.policyReason) {
      runtime.cdpFailure = { kind: "policy-blocked", reason: diagnostic.policyReason };
      return;
    }
    if (diagnostic.code === "dns_resolution_failed") {
      runtime.cdpFailure = {
        kind: "dns",
        terminal: diagnostic.dnsTerminal ?? isTerminalDnsResolutionMessage(diagnostic.message),
      };
      return;
    }
    runtime.cdpFailure = undefined;
  };
  const readCdpPages = async (timeoutMs: number | undefined, signal?: AbortSignal) => {
    let targets: { type: string; url: string }[];
    try {
      targets = await fetchJson<{ type: string; url: string }[]>(
        appendCdpPath(normalizeCdpHttpBaseForJsonEndpoints(profile.cdpUrl), "/json/list"),
        resolveTimeouts(timeoutMs).httpTimeoutMs,
        { signal },
        getCdpReachabilityPolicy(),
      );
    } catch (err) {
      const classification = classifyCdpFailure(err);
      recordCdpFailureClassification(classification);
      throw err;
    }
    runtime.cdpFailure = undefined;
    return targets.filter((target) => target.type === "page");
  };
  const observeExternalBrowserMode = async (
    diagnostic: ChromeCdpDiagnostic,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    if (!diagnostic.ok) {
      runtime.externalBrowserMode = undefined;
      return;
    }
    if (runtime.externalBrowserMode?.browserWebSocketUrl !== diagnostic.wsUrl) {
      const observation: NonNullable<ProfileRuntimeState["externalBrowserMode"]> = {
        browserWebSocketUrl: diagnostic.wsUrl,
        headless: inspectLocalChromeHeadlessMode({
          profile,
          browserWebSocketUrl: diagnostic.wsUrl,
          timeoutMs,
          signal: actor.controller.signal,
          ssrfPolicy: getCdpReachabilityPolicy(),
        }).then((headless) => {
          if (headless === undefined && runtime.externalBrowserMode === observation) {
            runtime.externalBrowserMode = undefined;
          }
          return headless;
        }),
      };
      runtime.externalBrowserMode = observation;
    }
    await waitForProfileOperation(runtime.externalBrowserMode.headless, signal);
  };
  const ensureExtensionRelay = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (capabilities.mode !== "local-extension") {
      return undefined;
    }
    const { ensureExtensionRelayForProfile } = await getExtensionRelayModule();
    const current = state();
    const relay = await ensureExtensionRelayForProfile(current, profile, signal);
    signal?.throwIfAborted();
    return relay;
  };
  const isReachable = async (
    timeoutMs?: number,
    options?: { signal?: AbortSignal; onDiagnostic?: (diagnostic: ChromeCdpDiagnostic) => void },
  ) => {
    const relay = await ensureExtensionRelay(options?.signal);
    if (relay?.ownership === "borrowed") {
      const ready = await relay.client.status();
      options?.signal?.throwIfAborted();
      return ready.ready && state().extensionRelays?.get(profile.name) === relay;
    }
    if (capabilities.usesChromeMcp) {
      assertChromeMcpCdpTransportAllowed(profile, getCdpReachabilityPolicy());
      const { listChromeMcpTabs } = await getChromeMcpModule();
      await listChromeMcpTabs(profile.name, profile, {
        ...(timeoutMs != null ? { timeoutMs } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      return true;
    }
    const { httpTimeoutMs, wsTimeoutMs } = resolveTimeouts(timeoutMs);
    const observesMode = profile.attachOnly && capabilities.supportsPerTabWs;
    return await isChromeCdpReady(
      profile.cdpUrl,
      httpTimeoutMs,
      wsTimeoutMs,
      getCdpReachabilityPolicy(),
      {
        signal: options?.signal,
        ...(observesMode || options?.onDiagnostic
          ? {
              onDiagnostic: async (diagnostic: ChromeCdpDiagnostic) => {
                options?.onDiagnostic?.(diagnostic);
                if (observesMode) {
                  await observeExternalBrowserMode(diagnostic, wsTimeoutMs, options?.signal);
                }
              },
            }
          : {}),
      },
    );
  };

  const isTransportAvailable: AvailabilityOps["isTransportAvailable"] = async (
    timeoutMs,
    signal,
    pageProbe,
  ) => {
    signal?.throwIfAborted();
    if (capabilities.usesChromeMcp) {
      const { getChromeMcpStatus } = await getChromeMcpModule();
      const status = getChromeMcpStatus(profile.name, profile);
      pageProbe?.onResult(status.tabCount);
      return status.running;
    }
    if (capabilities.mode === "local-extension") {
      const relay = state().extensionRelays?.get(profile.name);
      if (!relay) {
        return false;
      }
      const ready =
        relay.ownership === "owned"
          ? relay.bridge.extensionConnected
          : (await relay.client.status()).ready;
      signal?.throwIfAborted();
      if (!ready || state().extensionRelays?.get(profile.name) !== relay) {
        return false;
      }
      pageProbe?.onResult(
        relay.ownership === "owned"
          ? relay.bridge.accessibleTabs().length
          : Object.keys(runtime.tabAliases?.byTargetId ?? {}).length,
      );
      return true;
    }
    const tabs = await readCdpPages(timeoutMs, signal).catch(() => null);
    pageProbe?.onResult(tabs?.length ?? null);
    return tabs !== null;
  };

  const isHttpReachable: AvailabilityOps["isHttpReachable"] = (timeoutMs, signal, onDiagnostic) =>
    capabilities.usesChromeMcp || capabilities.mode === "local-extension"
      ? isTransportAvailable(timeoutMs, signal)
      : isChromeReachable(
          profile.cdpUrl,
          resolveTimeouts(timeoutMs).httpTimeoutMs,
          getCdpReachabilityPolicy(),
          signal,
          onDiagnostic ? { onDiagnostic } : undefined,
        );

  const describeCdpFailure = async (timeoutMs?: number, signal?: AbortSignal): Promise<string> => {
    const { httpTimeoutMs, wsTimeoutMs } = resolveTimeouts(timeoutMs);
    const diagnostic = await diagnoseChromeCdp(
      profile.cdpUrl,
      httpTimeoutMs,
      wsTimeoutMs,
      getCdpReachabilityPolicy(),
      signal,
    );
    return formatChromeCdpDiagnostic(diagnostic);
  };

  const stopExactRunning = async (running: RunningChrome) => {
    try {
      await stopOpenClawChrome(running);
      releaseProfileHandle(runtime, running);
    } catch (err) {
      actor.blockedReason = "managed Chrome cleanup failed";
      throw err;
    }
  };

  const adoptRunning = (running: RunningChrome, signal: AbortSignal): void => {
    if (
      !isProfileOperationCurrent({
        state: state(),
        runtime,
        signal,
      })
    ) {
      signal.throwIfAborted();
      throw new BrowserProfileUnavailableError(
        `Browser start for profile "${profile.name}" was superseded.`,
      );
    }
    if (
      !actor.handles.has(running) ||
      running.proc.exitCode != null ||
      running.proc.signalCode != null
    ) {
      throw new BrowserProfileUnavailableError(
        `Managed Chrome for profile "${profile.name}" exited before adoption.`,
      );
    }
    runtime.running = running;
  };

  const formatChromeMcpAttachFailure = (lastError: unknown): string => {
    const detail = lastError instanceof Error ? ` Last error: ${lastError.message}` : "";
    const message = lastError instanceof Error ? lastError.message : "";
    if (message.includes("DevToolsActivePort") || message.includes("Could not connect to Chrome")) {
      return (
        `Chrome MCP existing-session attach for profile "${profile.name}" could not connect to Chrome. ` +
        "Enable remote debugging in the browser inspect page, keep the browser open, approve the attach prompt, and retry. " +
        'If you do not need your signed-in browser session, use the managed "openclaw" profile instead.' +
        detail
      );
    }
    return (
      `Chrome MCP existing-session attach for profile "${profile.name}" timed out waiting for tabs to become available.` +
      ` Approve the browser attach prompt, keep the browser open, and retry.${detail}`
    );
  };

  const waitForPoll = async (delayMs: number, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    await delay(delayMs, undefined, { signal }).catch((error: unknown) => {
      throw signal.aborted
        ? signal.reason instanceof Error
          ? signal.reason
          : new Error("Browser availability wait aborted.", { cause: signal.reason })
        : error;
    });
  };

  const waitForChromeMcpReadyAfterAttach = async (signal: AbortSignal): Promise<void> => {
    const deadlineMs = performance.now() + CHROME_MCP_ATTACH_READY_WINDOW_MS;
    let lastError: unknown;
    while (performance.now() < deadlineMs) {
      try {
        const { listChromeMcpTabs } = await getChromeMcpModule();
        await listChromeMcpTabs(profile.name, profile, { signal });
        return;
      } catch (err) {
        lastError = err;
      }
      signal.throwIfAborted();
      await waitForPoll(CHROME_MCP_ATTACH_READY_POLL_MS, signal);
    }
    throw new BrowserProfileUnavailableError(formatChromeMcpAttachFailure(lastError));
  };

  const waitForAttachOnlyCdpReady = async (signal: AbortSignal): Promise<boolean> => {
    const deadlineMs = performance.now() + state().resolved.localCdpReadyTimeoutMs;
    while (performance.now() < deadlineMs) {
      let final = false;
      const ready = await isReachable(undefined, {
        signal,
        onDiagnostic: (diagnostic) => {
          final =
            !diagnostic.ok &&
            (diagnostic.connectionRefused === true ||
              diagnostic.code === "ssrf_blocked" ||
              diagnostic.code === "websocket_ssrf_blocked" ||
              (diagnostic.code === "dns_resolution_failed" &&
                (diagnostic.dnsTerminal ?? isTerminalDnsResolutionMessage(diagnostic.message))));
        },
      });
      if (ready) {
        return true;
      }
      if (final) {
        return false;
      }
      await waitForPoll(CDP_READY_AFTER_LAUNCH_POLL_MS, signal);
    }
    return false;
  };

  const launchManagedChrome = async (
    current: BrowserServerState,
    options: BrowserEnsureOptions | undefined,
    signal: AbortSignal,
  ) => {
    assertManagedLaunchNotCoolingDown(profile.name, runtime);
    try {
      return await launchOpenClawChrome(current.resolved, profile, {
        ...(typeof options?.headless === "boolean" ? { headlessOverride: options.headless } : {}),
        signal,
      });
    } catch (err) {
      if (err instanceof ManagedChromeCleanupError) {
        if (registerProfileHandle(runtime, err.running)) {
          actor.blockedReason = "managed Chrome cleanup failed";
        }
        throw err;
      }
      if (signal.aborted) {
        throw err;
      }
      if (
        !(
          err instanceof BrowserProfileUnavailableError &&
          err.metadata?.reason === BROWSER_ERROR_REASONS.noDisplayForHeadedProfile
        )
      ) {
        recordManagedLaunchFailure(runtime, err);
      }
      throw err;
    } finally {
      noteBrowserPageAccess("startedOrOpened");
    }
  };

  const ensureBrowserAvailableOnce = async (
    signal: AbortSignal,
    options?: BrowserEnsureOptions,
  ): Promise<void> => {
    signal.throwIfAborted();
    if (capabilities.usesChromeMcp) {
      if (profile.userDataDir && !fs.existsSync(profile.userDataDir)) {
        throw new BrowserProfileUnavailableError(
          `Browser user data directory not found for profile "${profile.name}": ${profile.userDataDir}`,
        );
      }
      assertChromeMcpCdpTransportAllowed(profile, getCdpReachabilityPolicy());
      const { ensureChromeMcpAvailable } = await getChromeMcpModule();
      await ensureChromeMcpAvailable(profile.name, profile, { signal });
      await waitForChromeMcpReadyAfterAttach(signal);
      return;
    }
    const current = state();
    const remoteCdp = capabilities.isRemote;
    const attachOnly = profile.attachOnly;
    if (runtime.running && capabilities.mode === "local-managed" && !attachOnly) {
      if (await isReachable(undefined, { signal })) {
        runtime.managedLaunchFailure = undefined;
        return;
      }
      throw new ProfileRestartRequiredError();
    }
    let httpReachable: boolean;
    let httpFailureDiagnostic: ChromeCdpDiagnostic | undefined;
    const recordHttpFailureDiagnostic = (diagnostic: ChromeCdpDiagnostic): void => {
      if (!diagnostic.ok) {
        httpFailureDiagnostic = diagnostic;
      }
      recordCdpFailureDiagnostic(diagnostic);
    };
    if (capabilities.mode === "local-extension") {
      const { ensureExtensionRelayForProfile } = await getExtensionRelayModule();
      const relay = await ensureExtensionRelayForProfile(current, profile, signal);
      const connected =
        relay.ownership === "borrowed"
          ? (
              await waitForProfileOperation(
                relay.client.status(CHROME_MCP_ATTACH_READY_WINDOW_MS),
                signal,
              )
            ).ready
          : await relay.bridge.waitForExtensionConnection(
              signal,
              CHROME_MCP_ATTACH_READY_WINDOW_MS,
            );
      signal.throwIfAborted();
      httpReachable =
        connected &&
        current.extensionRelays?.get(profile.name) === relay &&
        (await isHttpReachable(undefined, signal));
    } else {
      httpReachable = await isHttpReachable(undefined, signal, recordHttpFailureDiagnostic);
    }
    if (!httpReachable) {
      if ((attachOnly || remoteCdp) && opts.onEnsureAttachTarget) {
        noteBrowserPageAccess("startedOrOpened");
        await waitForProfileOperation(opts.onEnsureAttachTarget(profile), signal);
        signal.throwIfAborted();
        if (
          await isHttpReachable(
            PROFILE_ATTACH_RETRY_TIMEOUT_MS,
            signal,
            recordHttpFailureDiagnostic,
          )
        ) {
          return;
        }
      }
      if (attachOnlyCdp && (await waitForAttachOnlyCdpReady(signal))) {
        return;
      }
      if (!attachOnly && !remoteCdp && profile.cdpIsLoopback) {
        if (
          (await isHttpReachable(
            PROFILE_ATTACH_RETRY_TIMEOUT_MS,
            signal,
            recordHttpFailureDiagnostic,
          )) &&
          (await isReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS, { signal }))
        ) {
          runtime.managedLaunchFailure = undefined;
          return;
        }
      }
      if (attachOnly || remoteCdp) {
        if (capabilities.mode === "local-extension") {
          const { EXTENSION_PAIRING_HINT } = await getExtensionRelayModule();
          throw new BrowserProfileUnavailableError(
            `The OpenClaw Chrome extension is not connected for profile "${profile.name}". ` +
              `Open Chrome on this machine and check the extension popup shows "Connected". ${EXTENSION_PAIRING_HINT}`,
          );
        }
        throw remoteCdp
          ? throwRemoteCdpHttpUnavailable(httpFailureDiagnostic)
          : new BrowserProfileUnavailableError(
              `Browser attachOnly is enabled and profile "${profile.name}" is not running.`,
            );
      }
      const launched = await launchManagedChrome(current, options, signal);
      if (!registerProfileHandle(runtime, launched)) {
        throw new BrowserProfileUnavailableError(
          `Managed Chrome for profile "${profile.name}" exited before adoption.`,
        );
      }
      try {
        const ownsEndpoint = await isChromeCdpOwnedByPid(
          profile.cdpUrl,
          launched.pid,
          MANAGED_CDP_READY_HTTP_TIMEOUT_MS,
          getCdpReachabilityPolicy(),
          signal,
        );
        signal.throwIfAborted();
        if (!ownsEndpoint) {
          throw new BrowserProfileUnavailableError(
            `Managed Chrome for profile "${profile.name}" did not own its CDP endpoint.`,
          );
        }
        adoptRunning(launched, signal);
        if (actor.addressWarmupOnly) {
          scheduleAddressWarmupExpiry(current, runtime, launched, () =>
            readCdpPages(MANAGED_CDP_READY_HTTP_TIMEOUT_MS, signal),
          );
        }
        runtime.managedLaunchFailure = undefined;
      } catch (err) {
        await stopExactRunning(launched);
        if (!signal.aborted) {
          recordManagedLaunchFailure(runtime, err);
        }
        throw err;
      }
      return;
    }

    if (await isReachable(undefined, { signal })) {
      runtime.managedLaunchFailure = undefined;
      return;
    }

    if (attachOnly || remoteCdp) {
      if (opts.onEnsureAttachTarget) {
        noteBrowserPageAccess("startedOrOpened");
        await waitForProfileOperation(opts.onEnsureAttachTarget(profile), signal);
        signal.throwIfAborted();
        if (await isReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS, { signal })) {
          return;
        }
      }
      if (attachOnlyCdp && (await waitForAttachOnlyCdpReady(signal))) {
        return;
      }
      if (remoteCdp && (await isReachable(PROFILE_ATTACH_RETRY_TIMEOUT_MS, { signal }))) {
        return;
      }
      if (capabilities.mode === "local-extension") {
        const { EXTENSION_PAIRING_HINT } = await getExtensionRelayModule();
        throw new BrowserProfileUnavailableError(
          `The extension relay for profile "${profile.name}" is running but the OpenClaw Chrome extension is not connected. ${EXTENSION_PAIRING_HINT}`,
        );
      }
      const diagnostic = await describeCdpDiagnostic(PROFILE_ATTACH_RETRY_TIMEOUT_MS, signal);
      const dnsFailed = !diagnostic.ok && diagnostic.code === "dns_resolution_failed";
      const policyReason =
        !diagnostic.ok && diagnostic.policyReason
          ? diagnostic.policyReason
          : runtime.cdpFailure?.kind === "policy-blocked"
            ? runtime.cdpFailure.reason
            : "private";
      throw new BrowserProfileUnavailableError(
        remoteCdp
          ? isCdpBlockedByPolicyDiagnostic(diagnostic)
            ? `Remote CDP websocket for profile "${profile.name}" is blocked by the browser SSRF policy. ` +
              policyPhaseText(diagnostic) +
              formatPolicyRemedy(policyReason)
            : dnsFailed
              ? `Remote CDP websocket for profile "${profile.name}" could not resolve its CDP hostname. ` +
                `Check DNS for the CDP host. ${formatChromeCdpDiagnostic(diagnostic)}`
              : `Remote CDP websocket for profile "${profile.name}" is not reachable. ${formatChromeCdpDiagnostic(diagnostic)}`
          : `Browser attachOnly is enabled and CDP websocket for profile "${profile.name}" is not reachable. ${formatChromeCdpDiagnostic(diagnostic)}`,
      );
    }

    const detail = await describeCdpFailure(PROFILE_ATTACH_RETRY_TIMEOUT_MS, signal);
    throw new BrowserProfileUnavailableError(
      `Port ${profile.cdpPort} is in use for profile "${profile.name}" but not by openclaw. ` +
        `${formatLocalPortOwnershipHint(profile)} ${detail}`,
    );
  };

  const ensureBrowserAvailable = async (options?: BrowserEnsureOptions): Promise<void> => {
    options?.signal?.throwIfAborted();
    if (options?.prewarm && (!managed || runtime.running || actor.starts.size > 0)) {
      return;
    }
    const warmupRetirement = prepareAddressWarmupForStart(state, runtime, options);
    if (capabilities.mode === "local-extension") {
      await withProfileOperationLease({
        state: state(),
        runtime,
        signal: options?.signal,
        run: async (signal) => await ensureBrowserAvailableOnce(signal, options),
      });
      return;
    }

    const key = typeof options?.headless === "boolean" ? `headless:${options.headless}` : "default";
    for (;;) {
      try {
        const start = () =>
          enqueueProfileStart({
            state: state(),
            runtime,
            key,
            signal: options?.signal,
            run: async (signal) => {
              if (!managed && !attachOnlyCdp) {
                return await ensureBrowserAvailableOnce(signal, options);
              }
              const startup = new AbortController();
              const timer = setTimeout(
                () =>
                  startup.abort(
                    new BrowserProfileUnavailableError(
                      `Browser startup for profile "${profile.name}" did not finish within ${BROWSER_STARTUP_TIMEOUT_MS}ms. Check the browser startup logs before retrying.`,
                    ),
                  ),
                BROWSER_STARTUP_TIMEOUT_MS,
              );
              try {
                await ensureBrowserAvailableOnce(
                  AbortSignal.any([signal, startup.signal]),
                  options,
                );
              } catch (error) {
                if (startup.signal.aborted && !signal.aborted) {
                  recordManagedLaunchFailure(runtime, error);
                }
                throw error;
              } finally {
                clearTimeout(timer);
              }
            },
          });
        if (managed || attachOnlyCdp) {
          const started = waitForBrowserStartup(start);
          await (warmupRetirement ? Promise.all([started, warmupRetirement]) : started);
        } else {
          await start();
        }
        return;
      } catch (err) {
        if (!isProfileRestartRequiredError(err)) {
          throw err;
        }
        if (isWithinProfileOperationLease(runtime)) {
          throw err;
        }
        await beginProfileTransition({
          state: state(),
          runtime,
          reason: "managed Chrome restart required",
        });
      }
    }
  };

  const stopRunningBrowser = async (): Promise<{ stopped: boolean }> => {
    const current = state();
    assertProfileLifecycleContext({ state: current, runtime });
    runtime.managedLaunchFailure = undefined;
    const result = await beginProfileTransition({
      state: current,
      runtime,
      reason: "stop requested",
      managedChrome: "stop",
    });
    return {
      stopped: result.stopped || profile.attachOnly || capabilities.isRemote,
    };
  };

  return {
    isHttpReachable,
    isTransportAvailable,
    isReachable,
    ensureBrowserAvailable,
    stopRunningBrowser,
  };
}
