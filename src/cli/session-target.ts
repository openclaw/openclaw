import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { classifyGatewayConnectFailure } from "../../packages/gateway-protocol/src/connect-error-details.js";
import type {
  AgentsListResult,
  SessionsResolveParams,
  SessionsResolveResult,
} from "../../packages/gateway-protocol/src/index.js";
import { visibleWidth } from "../../packages/terminal-core/src/ansi.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatTextCell } from "../commands/text-format.js";
import { resolveCanonicalMainSessionKey } from "../config/sessions/main-session-key.js";
import {
  callGateway,
  GatewayStoredDeviceAuthUnavailableError,
  GatewayTransportError,
  type CallGatewayOptions,
} from "../gateway/call.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { projectGatewayUrlForDiagnostics } from "../gateway/connection-details.js";
import { normalizeAgentIdStrict, parseAgentSessionKey } from "../routing/session-key.js";
import { formatRecoveryCommand } from "./command-format.js";
import { expectedCliError, throwExpectedCliError } from "./expected-cli-error.js";
import { parseSessionTargetInput, SessionTargetParseError } from "./session-ref.js";

export type SessionTargetGateway = Pick<
  CallGatewayOptions,
  "config" | "url" | "token" | "password" | "tlsFingerprint"
>;

export async function callSessionTargetGateway<T>(params: {
  gateway: SessionTargetGateway;
  method: string;
  request?: unknown;
  requiredScope: "operator.read" | "operator.write" | "operator.admin";
  timeoutMs?: number;
  signal?: AbortSignal;
  linkSelector?: "shortId" | "reference";
  explicitProfile?: string;
}): Promise<T> {
  const explicitUrl = params.gateway.url?.trim() || undefined;
  try {
    return await callGateway<T>({
      config: params.gateway.config,
      url: explicitUrl,
      token: params.gateway.token,
      password: params.gateway.password,
      tlsFingerprint: params.gateway.tlsFingerprint,
      method: params.method,
      params: params.request,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      mode: GATEWAY_CLIENT_MODES.CLI,
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      ...(explicitUrl
        ? {
            useStoredDeviceAuth: true,
            requiredStoredDeviceAuthScopes: [params.requiredScope],
          }
        : {}),
    });
  } catch (error) {
    throw shapeTargetError(error, explicitUrl, params.linkSelector, params.explicitProfile);
  }
}

function candidateId(key: string): string {
  const uuid = key.match(/([0-9a-f]{8}-[0-9a-f-]{27})$/iu)?.[1]?.replaceAll("-", "");
  return (uuid ?? sanitizeTerminalText(key)).slice(0, 16);
}

function sessionsListHint(gatewayUrl: string | undefined, explicitProfile?: string): string {
  return gatewayUrl
    ? `Choose a full session key from that gateway's Control UI (${controlUiBaseUrl(gatewayUrl)}).`
    : `Run \`${formatRecoveryCommand("openclaw sessions list --all-agents --json --status-only", {
        OPENCLAW_PROFILE: explicitProfile,
        OPENCLAW_CONTAINER_HINT: process.env.OPENCLAW_CONTAINER_HINT,
      })}\` to choose a full session key. If hasMore is true and your key is missing, rerun the command with --limit all.`;
}

function controlUiBaseUrl(gatewayUrl: string): string {
  const url = new URL(gatewayUrl);
  url.protocol =
    url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol;
  return sanitizeTerminalText(url.toString().replace(/\/$/u, ""));
}

function shapeTargetError(
  error: unknown,
  gatewayUrl: string | undefined,
  linkSelector?: "shortId" | "reference",
  explicitProfile?: string,
): Error {
  if (
    linkSelector &&
    error instanceof GatewayClientRequestError &&
    error.gatewayCode === "INVALID_REQUEST" &&
    error.message.includes("invalid sessions.resolve params:") &&
    error.message.includes(`unexpected property '${linkSelector}'`)
  ) {
    const feature =
      linkSelector === "shortId" ? "short-link resolution" : "literal link resolution";
    return expectedCliError(
      `This gateway predates ${feature}; pass the full session key. ${sessionsListHint(gatewayUrl, explicitProfile)}`,
    );
  }
  if (error instanceof GatewayStoredDeviceAuthUnavailableError && gatewayUrl) {
    return expectedCliError(
      `No stored device auth for ${gatewayUrl}. Pass --token or --password once, approve the pairing request in that gateway's Control UI (Settings > Devices), then retry.`,
    );
  }
  if (!(error instanceof Error)) {
    return new Error(String(error));
  }
  if (/tls fingerprint/iu.test(error.message)) {
    return error;
  }
  if (
    error instanceof GatewayClientRequestError &&
    error.gatewayCode === "INVALID_REQUEST" &&
    error.message.includes("No session found")
  ) {
    return expectedCliError(`${error.message}\n${sessionsListHint(gatewayUrl, explicitProfile)}`);
  }
  const failure = classifyGatewayConnectFailure({
    ...(error instanceof GatewayClientRequestError ? { details: error.details } : {}),
    ...(error instanceof GatewayTransportError ? { reason: error.reason } : {}),
    message: error.message,
  });
  if (failure.kind === "identity-proxy") {
    return expectedCliError(`${failure.userMessage}\n${failure.remediation}`);
  }
  if (failure.kind === "unreachable") {
    const effectiveGatewayUrl =
      gatewayUrl ??
      (error instanceof GatewayTransportError ? error.connectionDetails.url : undefined);
    if (!effectiveGatewayUrl) {
      return error;
    }
    const hostname = URL.parse(effectiveGatewayUrl)?.hostname ?? "";
    const displayGatewayUrl = projectGatewayUrlForDiagnostics(effectiveGatewayUrl);
    const tailscaleHint = hostname.endsWith(".ts.net")
      ? " For this .ts.net host, check that Tailscale is connected and the gateway is reachable on your tailnet."
      : "";
    return expectedCliError(
      `${error.message}\nCould not reach gateway ${displayGatewayUrl}. Check whether the gateway is down and whether its tailnet or SSH tunnel is reachable.${tailscaleHint}`,
    );
  }
  return failure.remediation ? new Error(`${failure.userMessage}\n${failure.remediation}`) : error;
}

export async function resolveSessionTarget(params: {
  raw: string;
  gateway?: SessionTargetGateway;
  requiredScope?: "operator.read" | "operator.admin";
  explicitProfile?: string;
}) {
  const parsed = parseSessionTargetInput(params.raw);
  const targetUrl = parsed.kind === "url" ? `${parsed.origin}${parsed.basePath}` : undefined;
  if (targetUrl && params.gateway?.url) {
    throwExpectedCliError("pass one target: use either the session URL or --url, not both");
  }
  const gateway: SessionTargetGateway = {
    ...params.gateway,
    url: targetUrl ?? params.gateway?.url,
  };
  if (parsed.ref.kind === "main") {
    if (parsed.kind !== "url") {
      throw new SessionTargetParseError();
    }
    const agents = await callSessionTargetGateway<AgentsListResult>({
      gateway,
      method: "agents.list",
      request: {},
      requiredScope: params.requiredScope ?? "operator.read",
    });
    return {
      gateway,
      agentId: parsed.agentId,
      sessionKey: resolveCanonicalMainSessionKey({
        agentId: parsed.agentId,
        mainKey: agents.mainKey,
        sessionScope: agents.scope,
      }),
    };
  }

  const ref = parsed.ref;
  const resolve = (request: SessionsResolveParams) =>
    callSessionTargetGateway<SessionsResolveResult>({
      gateway,
      method: "sessions.resolve",
      request,
      requiredScope: params.requiredScope ?? "operator.read",
      linkSelector: request.shortId ? "shortId" : request.reference ? "reference" : undefined,
      explicitProfile: params.explicitProfile,
    });
  let result = await resolve(
    ref.kind === "short"
      ? {
          shortId: ref.shortId,
          ...(ref.slugHint ? { slugHint: ref.slugHint } : {}),
          ...(ref.literalSessionKey ? { allowMissing: true } : {}),
        }
      : { key: ref.sessionKey },
  );
  if (
    !result.ok &&
    !result.candidates &&
    parsed.kind === "url" &&
    ref.kind === "short" &&
    ref.literalSessionKey
  ) {
    result = await resolve({
      reference: { key: ref.literalSessionKey },
      agentId: parsed.agentId,
      includeGlobal: true,
      allowMissing: true,
    });
  }
  if (result.ok) {
    const keyOwner = parseAgentSessionKey(result.key)?.agentId;
    const owner = normalizeAgentIdStrict(result.agentId ?? keyOwner);
    if (!owner.ok || (keyOwner && keyOwner !== owner.value)) {
      return throwExpectedCliError(
        "Gateway returned a session without a consistent agent identity.",
      );
    }
    return { gateway, sessionKey: result.key, agentId: owner.value };
  }
  if (result.candidates?.length) {
    const rows = result.candidates.map((candidate) => ({
      name: sanitizeTerminalText(candidate.displayName?.trim() || "(unnamed)").replace(
        /\s+/gu,
        " ",
      ),
      id: candidateId(candidate.key),
    }));
    const nameWidth = Math.max(...rows.map((row) => visibleWidth(row.name)));
    const width = Math.max("SESSION".length, Math.min(40, nameWidth));
    return throwExpectedCliError(
      [
        "Session reference is ambiguous:",
        `${"SESSION".padEnd(width)}  ID PREFIX`,
        ...rows.map((row) => `${formatTextCell(row.name, width)}  ${row.id}`),
        `Pass a longer reference. ${sessionsListHint(gateway.url, params.explicitProfile)}`,
      ].join("\n"),
    );
  }
  return throwExpectedCliError(
    `No session found.\n${sessionsListHint(gateway.url, params.explicitProfile)}`,
  );
}
