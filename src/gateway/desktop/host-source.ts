import fs from "node:fs/promises";
import type { EnvironmentSummary } from "../../../packages/gateway-protocol/src/index.js";
import type { DesktopHostConfig } from "../../config/types.desktop.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import type { ComputerDesktopSession } from "../../plugins/computer-desktop.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import type { RfbAttachment } from "./attachment.js";
import { getHostDesktopGuidance } from "./host-guidance.js";
import { HostDesktopCredentialsRequiredError } from "./host-source-errors.js";
import type { DesktopAudioSource } from "./managed-linux-audio.js";
import {
  createManagedLinuxDesktop,
  type ManagedLinuxDesktop,
  type ManagedLinuxDesktopStatus,
} from "./managed-linux.js";
import { mintDesktopObserverToken } from "./observe-bridge.js";
import type { DesktopObserveRequester } from "./observe-requester.js";
import type { RfbPreauthDescriptor } from "./rfb-preauth.js";
import { classifyRfbSecurity, probeRfbServer, type RfbProbeResult } from "./rfb-probe.js";
import type { DesktopSessionRegistry } from "./session-registry.js";

const DEFAULT_HOST_DESKTOP_PORT = 5900;
const HOST_DESKTOP_PROBE_TIMEOUT_MS = 1_500;
const loadComputerRfb = createLazyRuntimeModule(
  () => import("../../node-host/desktop-computer-rfb.js"),
);

export type HostDesktopAcquireResult = {
  attachment: RfbAttachment;
  auth: "vnc-password" | "ard-account";
  vncPassword?: string;
  resolveAudio?: () => DesktopAudioSource | undefined;
  readonly audioUnavailableReason?: string;
};

export type HostDesktopStatus =
  | { enabled: false; state: "disabled"; port: number }
  | {
      enabled: true;
      state: "attached" | "unavailable" | "unprobed";
      security: "paired-native";
      port?: never;
    }
  | { enabled: true; state: "attached"; port: number; security: string }
  | { enabled: true; state: "unavailable"; port: number; security?: string }
  | {
      enabled: true;
      state: "managed";
      managedState: ManagedLinuxDesktopStatus["state"] | "unknown";
      port: number;
      display?: number;
      error?: string;
      security?: "VncAuth";
    };

export type HostDesktopInspection = {
  status: HostDesktopStatus;
  detail: string;
  unavailableReason?: "not-listening" | "not-rfb" | "unsupported";
};

function nonRfbError(port: number): string {
  return `desktop.host.port ${port} is occupied by a non-VNC service; configure desktop.host.port for the loopback VNC server, then retry`;
}

function unavailableError(port: number, platform: NodeJS.Platform): string {
  return `gateway host desktop is unavailable at 127.0.0.1:${port}. ${getHostDesktopGuidance(platform)}`;
}

function managedPlatformError(platform: NodeJS.Platform): string {
  return `desktop.host.managed is available only on Linux; disable it on ${platform} or configure desktop.host.port for an existing loopback VNC server`;
}

function managedInspection(
  managedStatus: ManagedLinuxDesktopStatus | { state: "unknown" },
): HostDesktopInspection {
  const status: Extract<HostDesktopStatus, { state: "managed" }> = {
    enabled: true,
    state: "managed",
    managedState: managedStatus.state,
    port: DEFAULT_HOST_DESKTOP_PORT,
  };
  if (managedStatus.state !== "not-started" && managedStatus.state !== "unknown") {
    status.port = managedStatus.port ?? DEFAULT_HOST_DESKTOP_PORT;
    if (managedStatus.display !== undefined) {
      status.display = managedStatus.display;
    }
  }
  if (managedStatus.state === "running") {
    return {
      status: { ...status, security: "VncAuth" },
      detail: `managed (running, display :${managedStatus.display}, port ${managedStatus.port}, security: VncAuth)`,
    };
  }
  if (managedStatus.state === "failed") {
    return {
      status: { ...status, error: managedStatus.error },
      detail: `managed (failed: ${managedStatus.error})`,
      unavailableReason: "unsupported",
    };
  }
  return {
    status,
    detail:
      managedStatus.state === "unknown"
        ? "managed (configured; runtime state is available from the running Gateway status)"
        : managedStatus.state === "starting"
          ? "managed (starting)"
          : "managed (not started)",
  };
}

type HostDesktopInspectionParams = {
  config?: DesktopHostConfig;
  platform?: NodeJS.Platform;
  managedDesktop?: ManagedLinuxDesktop;
};

type HostDesktopProbeAuthority = {
  assertCurrent?: () => void;
  signal?: AbortSignal;
};

function allowsNativeDesktop(config?: DesktopHostConfig): boolean {
  return (
    config?.native === true &&
    config.managed !== true &&
    config.port === undefined &&
    config.passwordFile === undefined
  );
}

function implicitVncRefused(probe: RfbProbeResult): boolean {
  return probe.kind === "unreachable" && probe.connectionRefused === true;
}

function nativeDesktopStatus(provider?: { available: boolean; error?: string }): HostDesktopStatus {
  return {
    enabled: true,
    state: provider?.available ? "attached" : provider?.error ? "unavailable" : "unprobed",
    security: "paired-native",
  };
}

export async function inspectHostDesktop(
  params: HostDesktopInspectionParams,
  authority?: HostDesktopProbeAuthority,
  preparedProbe?: RfbProbeResult,
): Promise<HostDesktopInspection> {
  return inspectConfiguredHostDesktop(params, "standalone", authority, preparedProbe);
}

export async function inspectHostDesktopSetup(
  params: Omit<HostDesktopInspectionParams, "managedDesktop">,
  preparedProbe?: RfbProbeResult,
): Promise<NonNullable<EnvironmentSummary["desktopSetup"]>> {
  const inspection = await inspectConfiguredHostDesktop(params, "setup", undefined, preparedProbe);
  if (inspection.status.state === "attached") {
    return { state: "ready" };
  }
  if (inspection.status.state === "managed") {
    return { state: "managed" };
  }
  return {
    state: inspection.unavailableReason === "not-listening" ? "needs-server" : "unsupported",
    detail: inspection.detail,
  };
}

async function readConfiguredVncPassword(
  passwordFile: string | undefined,
): Promise<{ password?: string; error?: string }> {
  if (!passwordFile) {
    return {};
  }
  let raw: string;
  try {
    raw = await fs.readFile(passwordFile, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      error: `could not read desktop.host.passwordFile ${passwordFile}: ${reason}; fix the absolute path or remove desktop.host.passwordFile so the UI can prompt`,
    };
  }
  const password = raw.replace(/[\r\n]+$/u, "");
  if (!password) {
    return {
      error:
        "desktop.host.passwordFile is empty; write the VNC password or remove desktop.host.passwordFile so the UI can prompt",
    };
  }
  registerSecretValueForRedaction(password);
  return { password };
}

async function inspectConfiguredHostDesktop(
  params: HostDesktopInspectionParams,
  mode: "standalone" | "setup" | "vnc",
  authority?: HostDesktopProbeAuthority,
  preparedProbe?: RfbProbeResult,
): Promise<HostDesktopInspection> {
  if (mode !== "setup" && params.config?.enabled !== true) {
    return {
      status: {
        enabled: false,
        state: "disabled",
        port: params.config?.port ?? DEFAULT_HOST_DESKTOP_PORT,
      },
      detail: "disabled; enable the Desktop lab with desktop.host.enabled=true",
    };
  }
  const port = params.config?.port ?? DEFAULT_HOST_DESKTOP_PORT;
  const platform = params.platform ?? process.platform;
  authority?.assertCurrent?.();
  const configuredPassword =
    mode !== "setup" ? await readConfiguredVncPassword(params.config?.passwordFile) : {};
  authority?.assertCurrent?.();
  const probe =
    preparedProbe ??
    (await probeRfbServer({
      host: "127.0.0.1",
      port,
      timeoutMs: HOST_DESKTOP_PROBE_TIMEOUT_MS,
      signal: authority?.signal,
      assertCurrent: authority?.assertCurrent,
      ...(configuredPassword.password ? { vncPassword: configuredPassword.password } : {}),
    }));
  if (mode === "standalone" && allowsNativeDesktop(params.config) && implicitVncRefused(probe)) {
    return {
      status: nativeDesktopStatus(),
      detail: "native sharing enabled. Check provider availability on the running Gateway.",
    };
  }
  const unavailable = (
    detail: string,
    unavailableReason: NonNullable<HostDesktopInspection["unavailableReason"]>,
    security?: string,
  ): HostDesktopInspection => ({
    status: {
      enabled: true,
      state: "unavailable",
      port,
      ...(security !== undefined ? { security } : {}),
    },
    detail,
    unavailableReason,
  });
  if (probe.kind === "unreachable" || probe.kind === "timeout") {
    if (params.config?.port === undefined && params.config?.managed === true) {
      if (platform !== "linux") {
        return unavailable(managedPlatformError(platform), "unsupported");
      }
      return managedInspection(params.managedDesktop?.status() ?? { state: "unknown" });
    }
    return unavailable(unavailableError(port, platform), "not-listening");
  }
  if (probe.kind === "not-rfb") {
    return unavailable(nonRfbError(port), "not-rfb");
  }
  if (probe.kind === "auth-rejected") {
    return unavailable(
      "VNC authentication failed; check desktop.host.passwordFile and retry",
      "unsupported",
      "VncAuth",
    );
  }
  const auth = classifyRfbSecurity(probe.securityTypes);
  const security =
    auth === "unsupported"
      ? probe.securityTypes.includes(19)
        ? "VeNCrypt"
        : "unsupported"
      : { "vnc-password": "VncAuth", "ard-account": "ARD", none: "None" }[auth];
  if (auth === "vnc-password" || auth === "ard-account") {
    return {
      status: { enabled: true, state: "attached", port, security },
      detail: `attached (127.0.0.1:${port}, security: ${security})`,
    };
  }
  const detail =
    auth === "none"
      ? `unavailable: unauthenticated VNC server at 127.0.0.1:${port}; require a password-protected VncAuth server, then retry`
      : `unavailable: ${security} security is not supported; configure a VncAuth server and desktop.host.passwordFile, then retry`;
  return unavailable(detail, "unsupported", security);
}

export function createHostDesktopSource(params: {
  config: DesktopHostConfig;
  platform?: NodeJS.Platform;
  managedDesktop?: ManagedLinuxDesktop;
}) {
  const port = params.config.port ?? DEFAULT_HOST_DESKTOP_PORT;
  const platform = params.platform ?? process.platform;
  const managedDesktop =
    params.managedDesktop ??
    (params.config.managed === true && platform === "linux"
      ? createManagedLinuxDesktop()
      : undefined);
  let selectedManagedDesktop = false;

  const acquireAttached = async (
    probe: Extract<RfbProbeResult, { kind: "rfb" }>,
    vncPassword?: string,
  ): Promise<HostDesktopAcquireResult> => {
    const security = classifyRfbSecurity(probe.securityTypes);
    if (security === "none") {
      throw new Error(
        `refusing unauthenticated VNC server on 127.0.0.1:${port}; require a password-protected VncAuth server, then retry`,
      );
    }
    if (security === "unsupported") {
      const name = probe.securityTypes.includes(19) ? "VeNCrypt" : "the offered VNC security";
      throw new Error(
        `${name} is not supported; configure a VncAuth server and desktop.host.passwordFile, then retry`,
      );
    }
    return {
      attachment: { kind: "tcp", host: "127.0.0.1", port },
      auth: security,
      ...(vncPassword ? { vncPassword } : {}),
    };
  };

  const acquire = async (
    assertCurrent?: () => void,
    preparedProbe?: RfbProbeResult,
  ): Promise<HostDesktopAcquireResult> => {
    assertCurrent?.();
    selectedManagedDesktop = false;
    const configuredPassword = await readConfiguredVncPassword(params.config.passwordFile);
    assertCurrent?.();
    const probe =
      preparedProbe ??
      (await probeRfbServer({
        host: "127.0.0.1",
        port,
        timeoutMs: HOST_DESKTOP_PROBE_TIMEOUT_MS,
        assertCurrent,
        ...(configuredPassword.password ? { vncPassword: configuredPassword.password } : {}),
      }));
    assertCurrent?.();
    if (probe.kind === "unreachable" || probe.kind === "timeout") {
      if (params.config.port === undefined && params.config.managed === true) {
        if (platform !== "linux") {
          throw new Error(managedPlatformError(platform));
        }
        if (!managedDesktop) {
          throw new Error("managed Linux desktop lifecycle is unavailable; retry");
        }
        const acquired = await managedDesktop.acquire();
        assertCurrent?.();
        selectedManagedDesktop = true;
        return acquired;
      }
      throw new Error(unavailableError(port, platform));
    }
    if (probe.kind === "not-rfb") {
      throw new Error(nonRfbError(port));
    }
    if (configuredPassword.error) {
      throw new Error(configuredPassword.error);
    }
    if (probe.kind === "auth-rejected") {
      throw new Error("VNC authentication failed; check desktop.host.passwordFile and retry");
    }
    return await acquireAttached(probe, configuredPassword.password);
  };

  return {
    acquire,
    acquireComputer: async (computerParams: { onStop(): Promise<void> }) => {
      if (!selectedManagedDesktop || !managedDesktop) {
        throw new Error(
          "COMPUTER_HOST_UNAVAILABLE: the selected host desktop is an external VNC server; its local computer session is unknown",
        );
      }
      return await managedDesktop.acquireComputer(computerParams);
    },
    teardown: managedDesktop
      ? () => {
          selectedManagedDesktop = false;
          return managedDesktop.stop();
        }
      : undefined,
    inspect: (authority?: HostDesktopProbeAuthority, preparedProbe?: RfbProbeResult) =>
      inspectConfiguredHostDesktop(
        {
          config: params.config,
          platform,
          managedDesktop,
        },
        "vnc",
        authority,
        preparedProbe,
      ),
  };
}

export type HostDesktopService = ReturnType<typeof createHostDesktopService>;

export function createHostDesktopService(params: {
  getConfig: () => DesktopHostConfig | undefined;
  registry: DesktopSessionRegistry;
  openComputer?: (request: {
    signal: AbortSignal;
    assertCurrent(): void;
  }) => Promise<ComputerDesktopSession>;
  computerStatus?: (options?: { probe?: boolean }) => Promise<{
    configured: boolean;
    available: boolean;
    error?: string;
  }>;
}) {
  type HostDesktopRuntime = {
    config: DesktopHostConfig;
    ownerEpoch: number;
    transport?: "native" | "vnc";
    controller: AbortController;
    source: ReturnType<typeof createHostDesktopSource>;
    stopping?: Promise<void>;
    takeovers: Set<string>;
    streams: Set<ReturnType<DesktopSessionRegistry["createStream"]>>;
  };
  let current: HostDesktopRuntime | undefined;
  let nextOwnerEpoch = 0;
  const isCurrent = (runtime: HostDesktopRuntime) => {
    const config = params.getConfig();
    return (
      current === runtime &&
      !runtime.controller.signal.aborted &&
      config?.enabled === true &&
      config.native === runtime.config.native &&
      config.managed === runtime.config.managed &&
      config.port === runtime.config.port &&
      config.passwordFile === runtime.config.passwordFile
    );
  };
  const assertCurrent = (runtime: HostDesktopRuntime) => {
    if (!isCurrent(runtime)) {
      throw new Error("gateway host desktop configuration changed; retry");
    }
  };
  const reconcileRuntimePolicy = async (transport?: "native" | "vnc") => {
    const runtime = current;
    if (
      !runtime ||
      (isCurrent(runtime) && (!transport || !runtime.transport || runtime.transport === transport))
    ) {
      return;
    }
    runtime.controller.abort();
    if (!runtime.stopping) {
      runtime.stopping = params.registry.stop("host", runtime.ownerEpoch).then(
        () => {
          if (current === runtime) {
            current = undefined;
          }
        },
        (error: unknown) => {
          runtime.stopping = undefined;
          throw error;
        },
      );
    }
    await runtime.stopping;
  };
  const resolveRuntime = async () => {
    await reconcileRuntimePolicy();
    const config = params.getConfig();
    if (config?.enabled !== true) {
      return undefined;
    }
    if (!current) {
      const ownerEpoch = nextOwnerEpoch++;
      const managedDesktop =
        config.managed === true && process.platform === "linux"
          ? createManagedLinuxDesktop({
              onFailed: () => {
                void params.registry.stop("host", ownerEpoch);
              },
            })
          : undefined;
      const snapshot = { ...config };
      current = {
        config: snapshot,
        ownerEpoch,
        controller: new AbortController(),
        takeovers: new Set(),
        streams: new Set(),
        source: createHostDesktopSource({
          config: snapshot,
          ...(managedDesktop ? { managedDesktop } : {}),
        }),
      };
    }
    return current;
  };
  const acquire = async (preparedProbe?: RfbProbeResult, selectedRuntime?: HostDesktopRuntime) => {
    const runtime = selectedRuntime ?? (await resolveRuntime());
    if (!runtime) {
      throw new Error(
        "gateway host desktop is disabled; enable the Desktop lab (config: desktop.host.enabled=true)",
      );
    }
    assertCurrent(runtime);
    const acquired = await params.registry.acquire({
      sourceKey: "host",
      ownerEpoch: runtime.ownerEpoch,
      start: () => runtime.source.acquire(() => assertCurrent(runtime), preparedProbe),
      ...(runtime.source.teardown ? { teardown: runtime.source.teardown } : {}),
    });
    assertCurrent(runtime);
    return { acquired, runtime };
  };
  const assertComputerInputAllowed = () => {
    const runtime = current;
    if (
      runtime &&
      isCurrent(runtime) &&
      params.registry.hasController("host", runtime.ownerEpoch)
    ) {
      throw new Error(
        "Computer input paused while the operator has control; use take_control to resume",
      );
    }
  };
  const assertAvailable = () => {
    if (params.getConfig()?.enabled !== true) {
      throw new Error("Gateway host desktop is disabled; enable the Desktop lab first");
    }
  };
  const selectComputerSource = async (
    config: DesktopHostConfig | undefined,
    authority?: HostDesktopProbeAuthority,
  ) => {
    authority?.assertCurrent?.();
    if (!allowsNativeDesktop(config)) {
      return { native: undefined, probe: undefined };
    }
    const probe = await probeRfbServer({
      host: "127.0.0.1",
      port: DEFAULT_HOST_DESKTOP_PORT,
      timeoutMs: HOST_DESKTOP_PROBE_TIMEOUT_MS,
      signal: authority?.signal,
      assertCurrent: authority?.assertCurrent,
    });
    authority?.assertCurrent?.();
    if (!implicitVncRefused(probe)) {
      return { native: undefined, probe };
    }
    const status = await params.computerStatus?.({ probe: false });
    authority?.assertCurrent?.();
    const native =
      !params.openComputer || status?.configured === false
        ? {
            configured: false,
            available: false,
            error:
              "Enable a supported computer provider on the Gateway host, then reopen the desktop.",
          }
        : (status ?? { configured: true, available: false });
    return { native, probe: undefined };
  };
  const observeNative = async (
    runtime: HostDesktopRuntime,
    request: { control: boolean; requester?: DesktopObserveRequester },
  ) => {
    const openComputer = params.openComputer;
    if (!openComputer) {
      throw new Error("Native Gateway desktop is unavailable");
    }
    await params.registry.activate({
      sourceKey: "host",
      ownerEpoch: runtime.ownerEpoch,
      teardown: async () => {
        await Promise.all([...runtime.streams].map((stream) => stream.stop()));
      },
    });
    assertCurrent(runtime);
    let releaseRevocation: (() => void) | undefined;
    const active = params.registry.createStream({
      sourceKey: "host",
      ownerEpoch: runtime.ownerEpoch,
      onStopped: () => {
        releaseRevocation?.();
        runtime.streams.delete(active);
      },
    });
    if (!active.reserve()) {
      throw new Error("Gateway desktop observer limit reached");
    }
    runtime.streams.add(active);
    const signal = AbortSignal.any([
      runtime.controller.signal,
      active.signal,
      ...(request.requester?.revocationSignal ? [request.requester.revocationSignal] : []),
      ...(request.requester?.signal ? [request.requester.signal] : []),
    ]);
    const assertHostCurrent = () => {
      signal.throwIfAborted();
      assertCurrent(runtime);
    };
    let computer: ComputerDesktopSession | undefined;
    try {
      // Keep the Gateway's revocation subscription alive after the observe RPC returns.
      releaseRevocation = request.requester?.retainRevocation?.();
      assertHostCurrent();
      if (request.requester?.isCurrent() === false) {
        throw new Error("Desktop observer connection is no longer current");
      }
      computer = await openComputer({ signal, assertCurrent: assertHostCurrent });
      const { createDesktopComputerRfbStream } = await loadComputerRfb();
      assertHostCurrent();
      const stream = createDesktopComputerRfbStream({ computer, signal });
      // Registry owns this local transport just like a paired-node reverse stream.
      const finished = createDeferredCore<{ error?: null }>();
      stream.once("close", () => finished.resolve({}));
      stream.on("error", () => {});
      const connection = { attached: Promise.resolve({ stream }), cancel: () => stream.destroy() };
      await active.connect(connection, () => finished.promise);
      assertHostCurrent();
      const attachment = active.publish();
      if (!attachment) {
        throw new Error("Gateway desktop stopped before publication");
      }
      const minted = mintDesktopObserverToken({
        sourceKey: "host",
        ownerEpoch: runtime.ownerEpoch,
        control: request.control,
        requester: {
          ...request.requester,
          signal,
          isCurrent: () => !signal.aborted && isCurrent(runtime),
        },
        attachment,
        preauth: { auth: "paired-native" },
        onAbandon: active.stop,
      });
      active.expireAt(minted.expiresAtMs);
      return {
        transport: "rfb" as const,
        wsPath: `/desktop/observe?token=${minted.token}`,
        expiresAtMs: minted.expiresAtMs,
        control: request.control,
        auth: "none" as const,
        preauthenticated: true as const,
      };
    } catch (error) {
      await active.stop();
      await computer?.close("open-failed");
      throw error;
    }
  };
  return {
    assertAvailable,
    assertComputerInputAllowed,
    async inspectSetup(): Promise<NonNullable<EnvironmentSummary["desktopSetup"]>> {
      const config = params.getConfig();
      const { native, probe } = await selectComputerSource(config);
      if (native) {
        // Setup eligibility does not start capture or certify a painted frame.
        return native.error
          ? { state: "unsupported", transport: "native", detail: native.error }
          : { state: "ready", transport: "native" };
      }
      return await inspectHostDesktopSetup({ config }, probe);
    },
    takeControl(this: void, idempotencyKey: string) {
      assertAvailable();
      const runtime = current;
      if (!runtime) {
        return;
      }
      if (!isCurrent(runtime) && !params.registry.hasController("host", runtime.ownerEpoch)) {
        return;
      }
      assertCurrent(runtime);
      if (!runtime.takeovers.has(idempotencyKey)) {
        params.registry.takeControl("host", runtime.ownerEpoch);
        runtime.takeovers.add(idempotencyKey);
      }
      assertComputerInputAllowed();
    },
    async observe(observeParams: {
      control: boolean;
      requester?: DesktopObserveRequester;
      credentials?: { username?: string; password?: string };
    }) {
      let selected = await resolveRuntime();
      const select = (runtime: HostDesktopRuntime) =>
        selectComputerSource(runtime.config, {
          signal: runtime.controller.signal,
          assertCurrent: () => assertCurrent(runtime),
        });
      let source = selected ? await select(selected) : undefined;
      if (selected?.transport && selected.transport !== (source?.native ? "native" : "vnc")) {
        await reconcileRuntimePolicy(source?.native ? "native" : "vnc");
        selected = await resolveRuntime();
        source = selected ? await select(selected) : undefined;
      }
      if (selected) {
        assertCurrent(selected);
        selected.transport = source?.native ? "native" : "vnc";
      }
      if (selected && source?.native) {
        if (!source.native.configured) {
          throw new Error(source.native.error);
        }
        return await observeNative(selected, observeParams);
      }
      const { acquired, runtime } = await acquire(source?.probe, selected);
      assertCurrent(runtime);
      const auth = acquired.auth;
      const audio = acquired.resolveAudio?.();
      if (!auth) {
        throw new Error("gateway host desktop authentication state is unavailable; retry observe");
      }
      let preauth: RfbPreauthDescriptor | undefined;
      if (auth === "ard-account") {
        const username = observeParams.credentials?.username?.trim() ?? "";
        const password = observeParams.credentials?.password ?? "";
        if (!username || !password) {
          throw new HostDesktopCredentialsRequiredError();
        }
        registerSecretValueForRedaction(password);
        preauth = { auth: "ard-account", credentials: { username, password } };
      }
      if (audio && auth === "vnc-password" && acquired.vncPassword) {
        preauth = { auth, credentials: { password: acquired.vncPassword } };
      }
      const minted = mintDesktopObserverToken({
        sourceKey: "host",
        ownerEpoch: runtime.ownerEpoch,
        control: observeParams.control,
        requester: {
          ...observeParams.requester,
          signal: observeParams.requester?.signal
            ? AbortSignal.any([runtime.controller.signal, observeParams.requester.signal])
            : runtime.controller.signal,
          isCurrent: () => isCurrent(runtime) && observeParams.requester?.isCurrent() !== false,
        },
        attachment: acquired.attachment,
        ...(audio ? { audio } : {}),
        ...(preauth ? { preauth } : {}),
      });
      return {
        transport: "rfb" as const,
        wsPath: `/desktop/observe?token=${minted.token}`,
        expiresAtMs: minted.expiresAtMs,
        control: observeParams.control,
        auth,
        ...(minted.audio ? { audio: minted.audio, preauthenticated: true } : {}),
        ...(!audio && acquired.audioUnavailableReason
          ? { audioUnavailableReason: "setup-unavailable" as const }
          : {}),
        ...(auth === "vnc-password" && acquired.vncPassword && !preauth
          ? { vncPassword: acquired.vncPassword }
          : {}),
      };
    },
    async acquireComputer(computerParams: { onStop(): Promise<void> }) {
      const { runtime } = await acquire();
      assertCurrent(runtime);
      const activity = params.registry.retainActivity("host", runtime.ownerEpoch);
      if (!activity) {
        throw new Error("COMPUTER_HOST_UNAVAILABLE: the host desktop stopped during acquisition");
      }
      try {
        const computer = await runtime.source.acquireComputer(computerParams);
        if (!isCurrent(runtime) || !activity.isCurrent() || !computer.isCurrent()) {
          computer.release();
          throw new Error("COMPUTER_HOST_UNAVAILABLE: the host desktop stopped during acquisition");
        }
        return {
          env: computer.env,
          isCurrent: () => isCurrent(runtime) && activity.isCurrent() && computer.isCurrent(),
          release() {
            computer.release();
            activity.release();
          },
        };
      } catch (error) {
        activity.release();
        throw error;
      }
    },
    async status() {
      const runtime = await resolveRuntime();
      if (!runtime) {
        return (await inspectHostDesktop({ config: params.getConfig() })).status;
      }
      assertCurrent(runtime);
      const { native, probe } = await selectComputerSource(runtime.config, {
        signal: runtime.controller.signal,
        assertCurrent: () => assertCurrent(runtime),
      });
      if (native) {
        assertCurrent(runtime);
        return nativeDesktopStatus(native);
      }
      return (
        await runtime.source.inspect(
          {
            assertCurrent: () => assertCurrent(runtime),
            signal: runtime.controller.signal,
          },
          probe,
        )
      ).status;
    },
    reconcileRuntimePolicy,
  };
}
