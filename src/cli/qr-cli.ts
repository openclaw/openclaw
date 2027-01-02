import os from "node:os";
import { hasNonEmptyString } from "@openclaw/normalization-core";
import type { Command } from "commander";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { requireTlsFingerprint } from "../../packages/gateway-client/src/client-address-utils.js";
import {
  DevicePairSetupCodeResultSchema,
  type DevicePairSetupCodeResult,
} from "../../packages/gateway-protocol/src/schema/devices.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveGatewayPort } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import { resolveGatewayCredentialsWithSecretInputs } from "../gateway/credentials-secret-inputs.js";
import { trimToUndefined } from "../gateway/credentials.js";
import { resolveCanonicalRequiredConfiguredSecretRefInputString } from "../gateway/resolve-configured-secret-input-string.js";
import { inspectGatewayTlsCertificate } from "../infra/tls/gateway.js";
import { renderQrTerminal } from "../media/qr-terminal.ts";
import {
  decodePairingSetupCode,
  resolvePairingGatewayUrl,
  resolvePairingSetupFromConfig,
  encodePairingSetupCode,
} from "../pairing/setup-code.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import {
  PAIRING_SETUP_BOOTSTRAP_PROFILE,
  VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
} from "../shared/device-bootstrap-profile.js";
import { runCommandWithRuntime } from "./cli-utils.js";
import { formatCliCommand } from "./command-format.js";
import { resolveCommandSecretRefsViaGateway } from "./command-secret-gateway.js";
import { getQrRemoteCommandSecretTargetIds } from "./command-secret-targets.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { formatDocsHelp } from "./help-format.js";

type QrCliOptions = {
  json?: boolean;
  setupCodeOnly?: boolean;
  ascii?: boolean;
  remote?: boolean;
  url?: string;
  publicUrl?: string;
  token?: string;
  password?: string;
  limited?: boolean;
  voiceNode?: boolean;
};

const LIMITED_TRANSPORT_WARNING =
  "This Gateway URL uses plaintext ws://, so the setup code was limited for safety. Use wss:// or Tailscale Serve, then generate a new code for full access.";

type RemoteQrSetupReply = Pick<
  DevicePairSetupCodeResult,
  "setupCode" | "auth" | "urlSource" | "access" | "accessDowngraded"
>;

const RemoteQrSetupReplySchema = Type.Object(
  Type.Pick(DevicePairSetupCodeResultSchema, [
    "setupCode",
    "auth",
    "urlSource",
    "access",
    "accessDowngraded",
  ]).properties,
  { additionalProperties: true },
);

function isRemoteQrSetupReply(reply: unknown): reply is RemoteQrSetupReply {
  return (
    Value.Check(RemoteQrSetupReplySchema, reply) &&
    hasNonEmptyString(reply.setupCode) &&
    hasNonEmptyString(reply.urlSource)
  );
}

function decodeRemoteSetupCode(setupCode: string): ReturnType<typeof decodePairingSetupCode> {
  try {
    return decodePairingSetupCode(setupCode);
  } catch (error) {
    throwExpectedCliError(error instanceof Error ? error.message : String(error));
  }
}

function shouldResolveLocalGatewayPasswordSecret(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  if (trimToUndefined(env.OPENCLAW_GATEWAY_PASSWORD)) {
    return false;
  }
  const authMode = cfg.gateway?.auth?.mode;
  if (authMode === "password") {
    return true;
  }
  if (authMode === "token" || authMode === "none" || authMode === "trusted-proxy") {
    return false;
  }
  const envToken = trimToUndefined(env.OPENCLAW_GATEWAY_TOKEN);
  const configTokenConfigured = hasConfiguredSecretInput(
    cfg.gateway?.auth?.token,
    cfg.secrets?.defaults,
  );
  return !envToken && !configTokenConfigured;
}

async function resolveRemoteQrSetup(
  cfg: OpenClawConfig,
  publicUrl: string | undefined,
  opts: QrCliOptions,
) {
  const { url, error } = await resolvePairingGatewayUrl(cfg, {
    env: process.env,
    preferRemoteUrl: true,
    networkInterfaces: os.networkInterfaces,
  });
  if (!url) {
    throwExpectedCliError(error ?? "Gateway URL unavailable.");
  }
  const remotePin = cfg.gateway?.remote?.tlsFingerprint;
  const tlsFingerprint = remotePin === undefined ? undefined : requireTlsFingerprint(remotePin);
  const { callGateway } = await import("../gateway/call.js");
  const auth = await resolveGatewayCredentialsWithSecretInputs({
    config: cfg,
    explicitAuth: { token: opts.token, password: opts.password },
    modeOverride: "remote",
    remoteTokenFallback: "remote-only",
    remotePasswordFallback: "remote-only",
  });
  const result: unknown = await callGateway({
    method: "device.pair.setupCode",
    config: { ...cfg, gateway: { ...cfg.gateway, mode: "remote" } },
    ignoreEnvUrlOverride: true,
    skipImplicitAuth: true,
    token: auth.token,
    password: auth.token ? undefined : auth.password,
    clientName: "cli",
    mode: "cli",
    scopes: ["operator.admin"],
    params: {
      publicUrl: publicUrl ?? url,
      includeQr: false,
      bootstrapProfile: opts.voiceNode ? "voice-node" : opts.limited ? "limited" : undefined,
    },
  });
  if (!isRemoteQrSetupReply(result)) {
    throwExpectedCliError(
      "The remote Gateway returned an invalid setup code response. Check that it is running a matching version, then try again.",
    );
  }
  const payload = decodeRemoteSetupCode(result.setupCode);
  if (!publicUrl && url.startsWith("wss://") && tlsFingerprint) {
    payload.tlsFingerprint = tlsFingerprint;
  }
  return {
    ok: true as const,
    payload,
    authLabel: result.auth,
    urlSource: publicUrl ? result.urlSource : "gateway.remote.url",
    access: result.access,
    accessDowngraded: result.accessDowngraded,
  };
}

async function printQrSetup(
  opts: QrCliOptions,
  resolved: Awaited<
    ReturnType<typeof resolvePairingSetupFromConfig> | ReturnType<typeof resolveRemoteQrSetup>
  >,
) {
  if (!resolved.ok) {
    throwExpectedCliError(resolved.error);
  }

  const setupCode = encodePairingSetupCode(resolved.payload);

  if (opts.json) {
    defaultRuntime.writeJson({
      setupCode,
      gatewayUrl: resolved.payload.url,
      ...(resolved.payload.urls ? { gatewayUrls: resolved.payload.urls } : {}),
      auth: resolved.authLabel,
      urlSource: resolved.urlSource,
      access: resolved.access,
      ...(resolved.accessDowngraded ? { accessDowngraded: true } : {}),
    });
    return;
  }

  if (opts.setupCodeOnly) {
    if (resolved.accessDowngraded) {
      defaultRuntime.error(theme.warn(LIMITED_TRANSPORT_WARNING));
    }
    defaultRuntime.writeStdout(setupCode);
    return;
  }

  const lines: string[] = [
    theme.heading("Pairing QR"),
    "Scan this with the OpenClaw mobile app (Onboarding -> Scan QR).",
    "",
  ];

  if (opts.ascii !== false) {
    const qrAscii = await renderQrTerminal(setupCode, { small: true });
    lines.push(qrAscii.trimEnd(), "");
  }

  lines.push(
    `${theme.muted("Setup code:")} ${setupCode}`,
    `${theme.muted("Gateway:")} ${resolved.payload.url}`,
    ...(resolved.payload.urls?.slice(1).map((url) => `${theme.muted("Fallback:")} ${url}`) ?? []),
    `${theme.muted("Auth:")} ${resolved.authLabel}`,
    ...(resolved.access ? [`${theme.muted("Access:")} ${resolved.access}`] : []),
    ...(resolved.accessDowngraded ? [theme.warn(LIMITED_TRANSPORT_WARNING)] : []),
    `${theme.muted("Source:")} ${resolved.urlSource}`,
    "",
    "Approve after scan with:",
    `  ${theme.command(formatCliCommand("openclaw devices list"))}`,
    `  ${theme.command(formatCliCommand("openclaw devices approve <requestId>"))}`,
  );

  defaultRuntime.writeStdout(lines.join("\n"));
}

export function registerQrCli(program: Command) {
  program
    .command("qr")
    .description("Generate a mobile pairing QR code and setup code")
    .addHelpText("after", () => formatDocsHelp("/cli/qr"))
    .option(
      "--remote",
      "Use gateway.remote.url and gateway.remote token/password (ignores device-pair publicUrl)",
      false,
    )
    .option("--url <url>", "Override gateway URL used in the setup payload")
    .option("--public-url <url>", "Override gateway public URL used in the setup payload")
    .option("--token <token>", "Override gateway token for setup payload")
    .option("--password <password>", "Override gateway password for setup payload")
    .option("--limited", "Pair with limited operator access (omit operator.admin)", false)
    .option("--voice-node", "Pair a voice node with node, read, and Talk access only", false)
    .option("--setup-code-only", "Print only the setup code", false)
    .option("--no-ascii", "Skip ASCII QR rendering")
    .option("--json", "Output JSON", false)
    .action(async (opts: QrCliOptions) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        if (opts.token && opts.password) {
          throwExpectedCliError("Use either --token or --password, not both.");
        }
        if (opts.limited && opts.voiceNode) {
          throwExpectedCliError("Use either --limited or --voice-node, not both.");
        }

        const token = trimToUndefined(opts.token) ?? "";
        const password = trimToUndefined(opts.password) ?? "";
        const wantsRemote = opts.remote === true;

        const loadedRaw = await captureRuntimeConfigAsyncReader()();
        const explicitUrl = trimToUndefined(opts.url) ?? trimToUndefined(opts.publicUrl);
        if (wantsRemote && trimToUndefined(loadedRaw.gateway?.remote?.url)) {
          return printQrSetup(opts, await resolveRemoteQrSetup(loadedRaw, explicitUrl, opts));
        }
        if (wantsRemote && !opts.url && !opts.publicUrl) {
          const tailscaleMode = loadedRaw.gateway?.tailscale?.mode ?? "off";
          const hasTailscaleServe = tailscaleMode === "serve" || tailscaleMode === "funnel";
          if (!hasTailscaleServe) {
            throwExpectedCliError(
              "qr --remote requires gateway.remote.url (or gateway.tailscale.mode=serve/funnel).",
            );
          }
        }
        let loaded = loadedRaw;
        let remoteDiagnostics: string[] = [];
        if (wantsRemote && !token && !password) {
          const resolvedRemote = await resolveCommandSecretRefsViaGateway({
            config: loadedRaw,
            commandName: "qr --remote",
            targetIds: getQrRemoteCommandSecretTargetIds(),
          });
          loaded = resolvedRemote.resolvedConfig;
          remoteDiagnostics = resolvedRemote.diagnostics;
        }
        const cfg = {
          ...loaded,
          gateway: {
            ...loaded.gateway,
            auth: {
              ...loaded.gateway?.auth,
            },
          },
        };
        if (!wantsRemote && !explicitUrl) {
          const { readActiveGatewayLockPort } = await import("../infra/gateway-lock.js");
          const listenerPort = await readActiveGatewayLockPort();
          if (listenerPort !== undefined) {
            cfg.gateway.port = listenerPort;
          }
        }
        const toStderr = opts.json === true || opts.setupCodeOnly === true;
        for (const entry of remoteDiagnostics) {
          const message = theme.warn(`[secrets] ${entry}`);
          if (toStderr) {
            defaultRuntime.error(message);
          } else {
            defaultRuntime.log(message);
          }
        }

        const authToken =
          token || (wantsRemote && !password ? trimToUndefined(cfg.gateway.remote?.token) : "");
        const authPassword =
          password ||
          (wantsRemote && !authToken ? trimToUndefined(cfg.gateway.remote?.password) : undefined);
        if (authToken) {
          cfg.gateway.auth.mode = "token";
          cfg.gateway.auth.token = authToken;
          cfg.gateway.auth.password = undefined;
        } else if (authPassword) {
          cfg.gateway.auth.mode = "password";
          cfg.gateway.auth.password = authPassword;
          cfg.gateway.auth.token = undefined;
        }
        if (
          !wantsRemote &&
          !password &&
          !token &&
          shouldResolveLocalGatewayPasswordSecret(cfg, process.env)
        ) {
          const resolvedPassword = await resolveCanonicalRequiredConfiguredSecretRefInputString({
            config: cfg,
            env: process.env,
            value: cfg.gateway.auth.password,
            path: "gateway.auth.password",
            unresolvedReasonStyle: "detailed",
          });
          if (resolvedPassword) {
            cfg.gateway.auth.password = resolvedPassword;
          }
        }

        const resolved = await resolvePairingSetupFromConfig(cfg, {
          publicUrl: explicitUrl,
          preferRemoteUrl: wantsRemote,
          ...(opts.voiceNode
            ? { bootstrapProfile: VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE }
            : opts.limited
              ? { bootstrapProfile: PAIRING_SETUP_BOOTSTRAP_PROFILE }
              : {}),
          runCommandWithTimeout: async (argv, runOpts) =>
            await runCommandWithTimeout(argv, {
              timeoutMs: runOpts.timeoutMs,
            }),
          loadLocalTlsFingerprint: async () => {
            const { readActiveGatewayLockPort } = await import("../infra/gateway-lock.js");
            const port = await readActiveGatewayLockPort({ requireInspection: true });
            if (port !== undefined) {
              const { createConfiguredGatewayLocalProbe } =
                await import("../gateway/local-http-probe.js");
              const target =
                port === resolveGatewayPort(cfg)
                  ? await createConfiguredGatewayLocalProbe(cfg).resolveWebSocketTarget(port)
                  : null;
              if (!target?.tlsFingerprint) {
                throwExpectedCliError(
                  "The Gateway's certificate couldn't be verified, so restart the Gateway or create the pairing code in a Control UI that's already connected.",
                );
              }
              return target.tlsFingerprint;
            }
            const certificate = await inspectGatewayTlsCertificate(cfg.gateway?.tls);
            return certificate.ok ? certificate.value.fingerprintSha256 : undefined;
          },
        });
        await printQrSetup(opts, resolved);
      });
    });
}
