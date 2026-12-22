import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CloudflareAccessCredentials } from "../../packages/gateway-client/src/cloudflare-access.js";
import type { DesktopHostConfig } from "../config/types.desktop.js";
import { classifyRfbSecurity, connectRfbServer } from "../gateway/desktop/rfb-probe.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import type { ComputerDesktopSession } from "../plugins/computer-desktop.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { NODE_DESKTOP_ATTACH_PATH } from "../shared/node-desktop-stream.js";
import { isWorkerDesktopArdPassword } from "../shared/worker-desktop-descriptor.js";
import { parseNodeWorkerDesktopStreamInput } from "../worker/node-desktop-protocol.js";
import { runNodeStreamTransport } from "./node-stream-transport.js";

const DEFAULT_DESKTOP_PORT = 5900;
const PROBE_TIMEOUT_MS = 1_500;
const TICKET_PATTERN = /^[a-f0-9]{48}$/u;
const MAX_VNC_PASSWORD_BYTES = 4 * 1024;
const loadComputerRfb = createLazyRuntimeModule(() => import("./desktop-computer-rfb.js"));

export function resolveNodeDesktopHostConfig(params: {
  config?: DesktopHostConfig;
  desktopSharingEnabled?: boolean;
  platform: NodeJS.Platform;
  ephemeral?: boolean;
}): DesktopHostConfig {
  return {
    ...params.config,
    enabled:
      params.ephemeral !== true &&
      (params.platform === "darwin" ||
        params.platform === "linux" ||
        params.platform === "win32") &&
      (params.desktopSharingEnabled ?? params.config?.enabled ?? true),
  };
}

function decodeDesktopStreamParams(raw?: string | null) {
  let value: unknown;
  try {
    value = raw ? JSON.parse(raw) : undefined;
  } catch {
    throw new Error("INVALID_REQUEST: desktop stream params malformed JSON");
  }
  if (!isRecord(value)) {
    throw new Error("INVALID_REQUEST: desktop stream params required");
  }
  const ticket = typeof value.ticket === "string" ? value.ticket.trim() : "";
  const attachPath = typeof value.attachPath === "string" ? value.attachPath.trim() : "";
  if (
    !TICKET_PATTERN.test(ticket) ||
    attachPath !== `${NODE_DESKTOP_ATTACH_PATH}?ticket=${ticket}`
  ) {
    throw new Error("INVALID_REQUEST: desktop stream ticket and attachPath required");
  }
  if (Object.keys(value).some((key) => key !== "ticket" && key !== "attachPath")) {
    throw new Error("INVALID_REQUEST: desktop stream params contain unsupported fields");
  }
  return { ticket, attachPath };
}

async function readVncPassword(
  passwordFile: string | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!passwordFile) {
    return undefined;
  }
  signal.throwIfAborted();
  const handle = await fs.open(passwordFile, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  const buffer = Buffer.alloc(MAX_VNC_PASSWORD_BYTES + 1);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("desktop password file must be a regular file");
    }
    if (stat.size > MAX_VNC_PASSWORD_BYTES) {
      throw new Error("desktop password file is too large");
    }
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    signal.throwIfAborted();
    if (bytesRead > MAX_VNC_PASSWORD_BYTES) {
      throw new Error("desktop password file is too large");
    }
    const password = buffer
      .subarray(0, bytesRead)
      .toString("utf8")
      .replace(/[\r\n]+$/u, "");
    if (!password) {
      throw new Error("desktop password file is empty");
    }
    registerSecretValueForRedaction(password);
    return password;
  } finally {
    buffer.fill(0);
    await handle.close();
  }
}

async function runNodeDesktopStreamCommand(params: {
  command: ReturnType<typeof decodeDesktopStreamParams>;
  gatewayUrl: string;
  gatewayTlsFingerprint?: string;
  gatewayCloudflareAccess?: CloudflareAccessCredentials;
  port: number;
  preparedProbe?: Awaited<ReturnType<typeof connectRfbServer>>;
  passwordFile?: string;
  username?: string;
  signal: AbortSignal;
  emitStatus?: (status: string) => Promise<void>;
}): Promise<void> {
  if (!Number.isInteger(params.port) || params.port < 1 || params.port > 65535) {
    throw new Error("desktop stream target port is invalid");
  }
  void params.emitStatus?.("checking local RFB server\n").catch(() => undefined);
  const probe =
    params.preparedProbe ??
    (await connectRfbServer({
      host: "127.0.0.1",
      port: params.port,
      timeoutMs: PROBE_TIMEOUT_MS,
      signal: params.signal,
    }));
  if (probe.kind !== "rfb") {
    throw new Error(
      probe.kind === "not-rfb"
        ? `desktop stream target 127.0.0.1:${params.port} is not an RFB server; set desktop.host.port to the node's VNC server port`
        : `desktop stream loopback RFB server is unavailable on port ${params.port}; enable System Settings -> General -> Sharing -> Screen Sharing on macOS, or start an authenticated loopback VNC server on Linux or Windows`,
    );
  }
  try {
    const auth = params.username
      ? probe.securityTypes.includes(30)
        ? "ard-account"
        : "unsupported"
      : classifyRfbSecurity(probe.securityTypes);
    if (auth === "none") {
      throw new Error("refusing unauthenticated loopback RFB server");
    }
    if (auth === "unsupported") {
      throw new Error("loopback RFB server security is unsupported");
    }
    const vncPassword =
      auth === "vnc-password" || (auth === "ard-account" && params.username)
        ? await readVncPassword(params.passwordFile, params.signal)
        : undefined;
    if (params.username && !isWorkerDesktopArdPassword(vncPassword)) {
      throw new Error(
        "lease-owned desktop ARD password must contain 1 through 63 UTF-8 bytes without NUL",
      );
    }
    if (params.signal.aborted) {
      return;
    }

    await runNodeStreamTransport({
      gatewayUrl: params.gatewayUrl,
      gatewayTlsFingerprint: params.gatewayTlsFingerprint,
      gatewayCloudflareAccess: params.gatewayCloudflareAccess,
      attachPath: params.command.attachPath,
      expectedAttachPath: NODE_DESKTOP_ATTACH_PATH,
      target: { stream: probe.stream },
      metadata: { auth, ...(vncPassword ? { vncPassword } : {}) },
      streamName: "desktop",
      signal: params.signal,
      emitStatus: params.emitStatus,
    });
  } finally {
    probe.stream.destroy();
  }
}

export async function invokeNodeDesktopStream(params: {
  paramsJSON?: string | null;
  gatewayUrl?: string;
  gatewayTlsFingerprint?: string;
  gatewayCloudflareAccess?: CloudflareAccessCredentials;
  config?: DesktopHostConfig;
  signal?: AbortSignal;
  emitStatus?: (status: string) => Promise<void>;
  openComputer?: () => Promise<ComputerDesktopSession>;
}): Promise<void> {
  if (!params.gatewayUrl || !params.signal) {
    throw new Error("desktop stream gateway connection is unavailable");
  }
  if (params.config?.enabled !== true) {
    throw new Error("desktop host streaming is disabled on this node");
  }
  const command = decodeDesktopStreamParams(params.paramsJSON);
  let preparedProbe: Awaited<ReturnType<typeof connectRfbServer>> | undefined;
  if (
    params.openComputer &&
    params.config.native === true &&
    params.config.managed !== true &&
    params.config.port === undefined &&
    params.config.passwordFile === undefined
  ) {
    preparedProbe = await connectRfbServer({
      host: "127.0.0.1",
      port: DEFAULT_DESKTOP_PORT,
      timeoutMs: PROBE_TIMEOUT_MS,
      signal: params.signal,
    });
  }
  if (
    params.openComputer &&
    preparedProbe?.kind === "unreachable" &&
    preparedProbe.connectionRefused === true
  ) {
    const computer = await params.openComputer();
    let closing: Promise<void> | undefined;
    const close = (reason: string) => (closing ??= computer.close(reason));
    let stream: import("node:stream").Duplex | undefined;
    try {
      params.signal.throwIfAborted();
      const { createDesktopComputerRfbStream } = await loadComputerRfb();
      params.signal.throwIfAborted();
      stream = createDesktopComputerRfbStream({
        computer: {
          snapshot: (signal) => computer.snapshot(signal),
          act: (input, signal) => computer.act(input, signal),
          close,
        },
        signal: params.signal,
      });
      // The transport only starts listening to the target after the WebSocket opens.
      const failed = new AbortController();
      stream.once("error", (error) => failed.abort(error));
      await runNodeStreamTransport({
        gatewayUrl: params.gatewayUrl,
        gatewayTlsFingerprint: params.gatewayTlsFingerprint,
        gatewayCloudflareAccess: params.gatewayCloudflareAccess,
        attachPath: command.attachPath,
        expectedAttachPath: NODE_DESKTOP_ATTACH_PATH,
        target: { stream },
        metadata: { auth: "paired-native" },
        streamName: "desktop",
        signal: AbortSignal.any([params.signal, failed.signal]),
        emitStatus: params.emitStatus,
      });
      failed.signal.throwIfAborted();
    } finally {
      stream?.destroy();
      await close("desktop-disconnect");
    }
    return;
  }
  await runNodeDesktopStreamCommand({
    command,
    gatewayUrl: params.gatewayUrl,
    gatewayTlsFingerprint: params.gatewayTlsFingerprint,
    gatewayCloudflareAccess: params.gatewayCloudflareAccess,
    port: params.config.port ?? DEFAULT_DESKTOP_PORT,
    preparedProbe,
    passwordFile: params.config.passwordFile,
    signal: params.signal,
    emitStatus: params.emitStatus,
  });
}

export async function invokeNodeWorkerDesktopStream(params: {
  paramsJSON?: string | null;
  gatewayUrl?: string;
  gatewayTlsFingerprint?: string;
  gatewayCloudflareAccess?: CloudflareAccessCredentials;
  signal?: AbortSignal;
}): Promise<void> {
  if (!params.gatewayUrl || !params.signal) {
    throw new Error("node worker desktop gateway connection is unavailable");
  }
  const command = parseNodeWorkerDesktopStreamInput(params.paramsJSON);
  await runNodeDesktopStreamCommand({
    command,
    gatewayUrl: params.gatewayUrl,
    gatewayTlsFingerprint: params.gatewayTlsFingerprint,
    gatewayCloudflareAccess: params.gatewayCloudflareAccess,
    port: command.port,
    passwordFile: command.passwordFilePath,
    username: command.username,
    signal: params.signal,
  });
}
