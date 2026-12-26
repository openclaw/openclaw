import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { readGatewayDispatchConfigWithShellEnvFallback } from "../config/gateway-dispatch-config.js";
import { buildGatewayConnectionDetails } from "../gateway/call.js";
import { resolveGatewayCredentialsWithSecretInputs } from "../gateway/credentials-secret-inputs.js";
import type { SessionForceKillResult } from "../gateway/session-force-kill.js";
import { formatErrorMessage } from "../infra/errors.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";

type ForceKillResponse = Partial<SessionForceKillResult> & {
  ok?: boolean;
  sessionKey?: string;
  error?: { message?: string };
};

export function resolveForceKillUrl(gatewayUrl: string, key: string, agentId?: string): URL {
  const url = new URL(`/sessions/${encodeURIComponent(key)}/force-kill`, gatewayUrl);
  url.protocol =
    url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol;
  if (agentId) {
    url.searchParams.set("agentId", agentId);
  }
  return url;
}

export async function sessionsForceKillCommand(
  opts: {
    key: string;
    agent?: string;
    url?: string;
    token?: string;
    password?: string;
    json?: boolean;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  const agent = opts.agent?.trim();
  if (opts.agent !== undefined && !agent) {
    throwExpectedCliError("--agent must not be blank");
  }
  const config = await readGatewayDispatchConfigWithShellEnvFallback();
  const connection = buildGatewayConnectionDetails({ config, url: opts.url });
  const credentials = await resolveGatewayCredentialsWithSecretInputs({
    config,
    explicitAuth: { token: opts.token, password: opts.password },
    urlOverride: opts.url,
    urlOverrideSource: opts.url ? "cli" : undefined,
  });
  const secret = credentials.token ?? credentials.password;
  if (!secret) {
    throwExpectedCliError(
      "Force-kill needs the Gateway token or password. Pass --token or --password, or run it where the Gateway config has them.",
    );
  }
  let response: Response;
  try {
    response = await fetch(resolveForceKillUrl(connection.url, opts.key, agent), {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
    });
  } catch (error) {
    throwExpectedCliError(
      `Could not reach the Gateway at ${sanitizeTerminalText(connection.url)}: ${formatErrorMessage(error)}`,
    );
  }
  const body = (await response.json().catch(() => ({}))) as ForceKillResponse;
  if (opts.json) {
    writeRuntimeJson(runtime, body);
  }
  if (!response.ok || body.ok !== true) {
    if (!opts.json) {
      runtime.error(
        `Force-kill failed (${response.status}): ${sanitizeTerminalText(body.error?.message ?? response.statusText)}`,
      );
    }
    runtime.exit(1);
    return;
  }
  if (!opts.json) {
    runtime.log(
      [
        `Force-killed session ${sanitizeTerminalText(body.sessionKey ?? opts.key)}.`,
        `Turns ended: ${body.turnsAborted ?? 0}. Queued messages dropped: ${body.queuedCancelled ?? 0}.`,
        `Subagents stopped: ${body.subagents ?? 0}.`,
        `Subagent results not added to the chat: ${body.resultsHeld ?? 0}.`,
        ...(body.failures?.length
          ? [`Some parts could not be stopped: ${sanitizeTerminalText(body.failures.join("; "))}`]
          : []),
        "Cleanup continues in the background; saved history stays readable.",
      ].join("\n"),
    );
  }
}
