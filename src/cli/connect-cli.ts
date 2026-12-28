// One-paste node onboarding from setup codes or single-use Gateway join URLs.
import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { normalizeMimeType } from "@openclaw/media-core/mime";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import {
  buildCloudflareAccessHeaders,
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  type CloudflareAccessCredentials,
} from "../../packages/gateway-client/src/cloudflare-access.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { captureRuntimeConfigAsyncReader, mutateConfigFileWithRetry } from "../config/config.js";
import { isLoopbackHost } from "../gateway/net.js";
import { formatErrorMessage, readErrorCause } from "../infra/errors.js";
import { cancelUnreadResponseBody, readResponseWithLimit } from "../infra/http-body.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { normalizeHostname } from "../infra/net/hostname.js";
import { loadNodeHostConfig, type NodeHostGatewayConfig } from "../node-host/config.js";
import { formatGatewayCandidateUrl } from "../node-host/gateway-candidate-connection.js";
import {
  nodeHostCloudflareAccessConfigFromEnv,
  nodeHostGatewayMatchesUrl,
  nodeHostGatewaysShareOrigin,
  resolveNodeHostCloudflareAccess,
  type NodeHostCloudflareAccessConfig,
} from "../node-host/gateway-cloudflare-access.js";
import { loadResumableNodeHostGateway, runNodeHost } from "../node-host/runner.js";
import { isDevicePairingJoinCode } from "../pairing/join-code.js";
import { decodePairingSetupCode, encodePairingSetupCode } from "../pairing/setup-code.js";
import { defaultRuntime } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { formatCliCommand } from "./command-format.js";
import { formatDocsHelp, formatHelpExamples } from "./help-format.js";
import { addNodeCommandOptions } from "./node-cli/command-options.js";
import { findNodeServiceConfigMismatch } from "./node-cli/daemon.install-context.js";
import { runNodeDaemonInstall } from "./node-cli/daemon.js";
import { resolveNodePairGatewayPayload } from "./node-cli/gateway-options.js";
import { getProgramContext } from "./program/program-context.js";
import { quoteCliArg, quotePowerShellArg } from "./quote-cli-arg.js";

type ConnectCommandOptions = {
  service?: boolean;
  ephemeral?: boolean;
  sessionHost?: boolean;
  targetFile?: string;
  discoveryUrl?: string;
  displayName?: string;
  commands?: string[];
  allCommands?: boolean;
};

type PairingSetupPayload = ReturnType<typeof decodePairingSetupCode>;

const MAX_JOIN_PAYLOAD_BYTES = 24 * 1024;
const MAX_TARGET_FILE_BYTES = 64 * 1024;
const JOIN_FETCH_TIMEOUT_MS = 15_000;

function parseJoinTarget(target: string): URL | null {
  const parsed = URL.parse(target);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return null;
  }
  const match = /(?:^|\/)j\/([^/]+)$/u.exec(parsed.pathname);
  const shortcode = match?.[1] ?? "";
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !isDevicePairingJoinCode(shortcode)
  ) {
    throw new Error("Join URL must end with the exact /j/<shortcode> form.");
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error("Plain HTTP join URLs are allowed only for loopback gateways.");
  }
  return parsed;
}

async function fetchJoinPayload(
  target: URL,
  cloudflareAccess?: CloudflareAccessCredentials,
  signal?: AbortSignal,
): Promise<PairingSetupPayload | undefined> {
  const expectedHost = normalizeHostname(target.hostname);
  let release: () => Promise<void> = async () => {};
  try {
    signal?.throwIfAborted();
    const guarded = await fetchWithSsrFGuard({
      url: target.toString(),
      auditContext: "openclaw-connect-join",
      maxRedirects: 0,
      requireHttps: target.protocol === "https:",
      timeoutMs: JOIN_FETCH_TIMEOUT_MS,
      signal,
      ...(cloudflareAccess
        ? {
            init: { headers: buildCloudflareAccessHeaders(cloudflareAccess) },
            capture: {
              sensitiveRequestHeaderNames: [
                CF_ACCESS_CLIENT_ID_HEADER,
                CF_ACCESS_CLIENT_SECRET_HEADER,
              ],
            },
          }
        : {}),
      policy: {
        allowPrivateNetwork: true,
        allowedHostnames: [expectedHost],
        hostnameAllowlist: [expectedHost],
      },
    });
    release = guarded.release;
    signal?.throwIfAborted();
    const response = guarded.response;
    if (
      !response.ok ||
      normalizeMimeType(response.headers.get("content-type")) !== "application/json"
    ) {
      await cancelUnreadResponseBody(response);
      throw new Error("Gateway join code was not found or has expired.");
    }
    const body = await readResponseWithLimit(response, MAX_JOIN_PAYLOAD_BYTES, { signal });
    signal?.throwIfAborted();
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown;
    } catch {
      throw new Error("Gateway returned an invalid pairing payload.");
    }
    return decodePairingSetupCode(encodePairingSetupCode(decoded as PairingSetupPayload));
  } catch (error) {
    if (signal?.aborted) {
      return undefined;
    }
    if (error instanceof Error && error.message.startsWith("Gateway ")) {
      throw error;
    }
    // fetch rejects with a bare "fetch failed"; the cause names the network failure.
    const reason =
      error instanceof TypeError && error.message === "fetch failed"
        ? (readErrorCause(error) ?? error)
        : error;
    throw new Error(
      `Could not fetch the Gateway join payload securely: ${formatErrorMessage(reason)}`,
      { cause: error },
    );
  } finally {
    await release();
  }
}

/** Connect only redeems one-shot targets; a saved pairing resumes through `openclaw node`. */
function formatMissingTargetError(
  opts: ConnectCommandOptions,
  savedGateway: NodeHostGatewayConfig | undefined,
): string {
  const missing = "Connect target is required.";
  // Provider-managed ephemeral nodes always replay their own setup code.
  if (opts.ephemeral) {
    return missing;
  }
  // Only the fixed prefix is formatted: quoted user values may contain --profile text.
  const command = (fixed: string, ...args: string[]) =>
    [formatCliCommand(fixed), ...args].join(" ");
  const quote = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
  const sessionHostFlags = opts.sessionHost ? ["--session-host"] : [];
  const hostFlags = [
    ...(opts.displayName !== undefined ? ["--display-name", quote(opts.displayName)] : []),
    ...(opts.commands ? ["--commands", quote(opts.commands.join(","))] : []),
    ...(opts.allCommands ? ["--all-commands"] : []),
  ];
  const pair = `mint a join URL on the Gateway host with ${command("openclaw devices join-code")}, then run: ${command("openclaw connect <join-url>", ...(opts.service ? ["--service"] : []), ...sessionHostFlags, ...hostFlags)}`;
  if (!savedGateway) {
    return `${missing} To pair this machine, ${pair}`;
  }
  // Mirror the post-pairing steps of `connect --service [--session-host]`.
  const reconnect = opts.service
    ? [
        ...(opts.sessionHost
          ? [command("openclaw config set nodeHost.workerRuns.enabled true")]
          : []),
        command("openclaw node install --force", ...hostFlags),
      ].join(", then ")
    : command("openclaw node run", ...sessionHostFlags, ...hostFlags);
  // Device tokens are not bound to an endpoint, so a failed switch to another Gateway can
  // leave the old token beside the new endpoint; the reconnect hint stays conditional.
  return [
    `${missing} Join URLs and setup codes are single-use.`,
    `If this machine is still paired with ${formatGatewayCandidateUrl(savedGateway)}, reconnect with the saved pairing: ${reconnect}`,
    `Otherwise, ${pair}`,
  ].join("\n");
}

async function resolveConnectTarget(
  target: string | undefined,
  targetFile: string | undefined,
): Promise<string | undefined> {
  if (target && targetFile) {
    throw new Error("Provide the connect target or --target-file, not both.");
  }
  if (target) {
    return target;
  }
  const filePath = readNonBlankString(targetFile);
  if (!filePath) {
    return undefined;
  }
  let buffer: Buffer;
  try {
    // The original fs.readFile behavior followed symlinks in the target path.
    // Resolve intentional links before the regular-file safety check so
    // symlinked secret-mount or one-shot target files keep working.
    const resolvedFilePath = await fs.realpath(filePath);
    ({ buffer } = await readRegularFile({
      filePath: resolvedFilePath,
      maxBytes: MAX_TARGET_FILE_BYTES,
    }));
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not read --target-file ${filePath} (max ${MAX_TARGET_FILE_BYTES} bytes): ${cause}`,
      { cause: error },
    );
  }
  if (!isUtf8(buffer)) {
    throw new Error("Connect target file must be valid UTF-8.");
  }
  const value = buffer.toString("utf8").trim();
  if (!value) {
    throw new Error("Connect target file is empty.");
  }
  await fs.rm(filePath, { force: true });
  return value;
}

export function registerConnectCli(program: Command): void {
  const shell = getProgramContext(program)?.runtimeRecoveryEnv ?? process.env;
  addNodeCommandOptions(
    program.command("connect").description("Connect this machine to an OpenClaw Gateway as a node"),
  )
    .argument("[target]", "openclaw-node URL, oc-pair URL, setup code, or HTTPS Gateway join URL")
    .option("--service", "Install and run the node host as an OS service", false)
    .option("--ephemeral", "Run as an environment-managed disposable session host", false)
    .option(
      "--session-host",
      "Host worker sessions (process-scoped unless installed as a service)",
      false,
    )
    .option("--target-file <path>", "Read the connect target from a private file and remove it")
    .option("--display-name <name>", "Override the node display name")
    .option("--discovery-url <url>", "Discovery API origin for an openclaw-node invitation")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw connect oc-pair://<setup-code>", "Connect in the foreground."],
          [
            "openclaw connect https://gateway.example/j/<code> --service",
            "Install the node host service.",
          ],
          [
            "openclaw connect https://gateway.example/j/<code> --service --session-host",
            "Install a worker-session host service.",
          ],
        ])}\n${formatDocsHelp("/cli/connect")}`,
    )
    .action(async (target: string | undefined, opts: ConnectCommandOptions) => {
      try {
        if (opts.ephemeral && opts.sessionHost) {
          throw new Error("--ephemeral cannot be combined with --session-host.");
        }
        if (opts.ephemeral && opts.service) {
          throw new Error("--ephemeral cannot be combined with --service.");
        }
        const configMismatch =
          opts.service && (target || opts.targetFile)
            ? await findNodeServiceConfigMismatch()
            : undefined;
        if (configMismatch) {
          throw new Error(configMismatch);
        }
        const resolvedTarget = await resolveConnectTarget(target, opts.targetFile);
        if (!resolvedTarget) {
          throw new Error(formatMissingTargetError(opts, await loadResumableNodeHostGateway()));
        }
        // Route node invitations before legacy setup decoding or Gateway credential lookup.
        if (URL.parse(resolvedTarget)?.protocol === "openclaw-node:") {
          if (opts.ephemeral || opts.sessionHost) {
            throw new Error(
              "OpenClaw ID node invitations do not support --ephemeral or --session-host.",
            );
          }
          const { runNodeJoin } = await import("../node-host/openclaw-id-join.js");
          await runNodeJoin(resolvedTarget, {
            shellProxyUrl: shell.OPENCLAW_PROXY_URL,
            shellExtraCaCerts: shell.NODE_EXTRA_CA_CERTS,
            service: opts.service,
            discoveryUrl: opts.discoveryUrl,
            displayName: opts.displayName,
            commands: opts.commands,
            allCommands: opts.allCommands,
          });
          return;
        }
        if (opts.discoveryUrl !== undefined) {
          throw new Error("--discovery-url requires an openclaw-node invitation link.");
        }
        const joinTarget = parseJoinTarget(resolvedTarget);
        const signal = joinTarget ? getAsyncWorkSignal() : undefined;
        const saved = await loadNodeHostConfig();
        let initialCloudflareAccess: NodeHostCloudflareAccessConfig | undefined;
        if (joinTarget) {
          const savedGateway = saved?.gateway;
          const env = process.env;
          initialCloudflareAccess =
            (savedGateway && nodeHostGatewayMatchesUrl(savedGateway, joinTarget)
              ? savedGateway.cloudflareAccess
              : undefined) ?? nodeHostCloudflareAccessConfigFromEnv(env);
        }
        if (initialCloudflareAccess && joinTarget?.protocol !== "https:") {
          throw new Error("Cloudflare Access credentials require an HTTPS join URL.");
        }
        const joinCredentials = await resolveNodeHostCloudflareAccess({
          value: initialCloudflareAccess,
          config: await captureRuntimeConfigAsyncReader()(),
          env: process.env,
        });
        // Providers replay setup codes on restart. The node runtime may use an expired
        // code only to reconnect with a saved device token for the same Gateway.
        const payload = joinTarget
          ? await fetchJoinPayload(joinTarget, joinCredentials, signal)
          : decodePairingSetupCode(resolvedTarget, { allowExpired: opts.ephemeral === true });
        if (!payload || signal?.aborted) {
          return;
        }
        const pair = resolveNodePairGatewayPayload(payload);
        const cloudflareAccess =
          initialCloudflareAccess ??
          (saved?.gateway && nodeHostGatewaysShareOrigin(saved.gateway, pair.candidates[0]!)
            ? saved.gateway.cloudflareAccess
            : undefined) ??
          nodeHostCloudflareAccessConfigFromEnv(process.env);
        const gatewayCandidates = pair.candidates.map((candidate, index) => {
          const boundToAccessOrigin = joinTarget
            ? nodeHostGatewayMatchesUrl(candidate, joinTarget)
            : index === 0;
          return boundToAccessOrigin && cloudflareAccess
            ? { ...candidate, cloudflareAccess }
            : candidate;
        });
        const forceWorkerRuns =
          opts.ephemeral === true || (opts.sessionHost === true && !opts.service);
        const nodeRunOptions = {
          gatewayHost: pair.host,
          gatewayPort: pair.port,
          gatewayTls: pair.tls,
          gatewayTlsFingerprint: pair.tlsFingerprint,
          gatewayContextPath: pair.contextPath,
          ...(gatewayCandidates[0]?.cloudflareAccess
            ? { gatewayCloudflareAccess: gatewayCandidates[0].cloudflareAccess }
            : {}),
          gatewayCandidates,
          gatewayBootstrapToken: pair.bootstrapToken,
          ...(opts.ephemeral === true && pair.expiresAtMs !== undefined
            ? { gatewayBootstrapExpiresAtMs: pair.expiresAtMs }
            : {}),
          // Environment-managed nodes reuse their persisted device token when a provider
          // replays setup after the one-shot bootstrap credential has been consumed.
          preferGatewayBootstrapToken: opts.ephemeral !== true,
          ...(forceWorkerRuns ? { forceWorkerRuns: true } : {}),
          ...(opts.ephemeral === true ? { ephemeral: true } : {}),
          displayName: opts.displayName,
          commands: opts.commands,
          allCommands: opts.allCommands,
        };

        if (!opts.service) {
          await runNodeHost(nodeRunOptions);
          return;
        }

        // The first hello stores durable device auth and the winning endpoint before
        // installation, so the service never persists the one-shot bootstrap bearer.
        await runNodeHost({ ...nodeRunOptions, stopAfterFirstConnect: true });
        if (opts.sessionHost) {
          await mutateConfigFileWithRetry({
            writeOptions: {
              auditOrigin: "cli",
              explicitSetPaths: [["nodeHost", "workerRuns", "enabled"]],
            },
            mutate: (draft) => {
              draft.nodeHost = {
                ...draft.nodeHost,
                workerRuns: { ...draft.nodeHost?.workerRuns, enabled: true },
              };
            },
          });
        }
        await runNodeDaemonInstall({
          shellProxyUrl: shell.OPENCLAW_PROXY_URL,
          shellExtraCaCerts: shell.NODE_EXTRA_CA_CERTS,
          displayName: opts.displayName,
          commands: opts.commands,
          allCommands: opts.allCommands,
          force: true,
        });
      } catch (error) {
        defaultRuntime.error(error instanceof Error ? error.message : String(error));
        defaultRuntime.exit(1);
      }
    });
}
