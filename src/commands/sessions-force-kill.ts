import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { formatCliJsonFailure, rethrowExpectedCliError } from "../cli/failure-output.js";
import { callGatewayFromCliWithTransport } from "../cli/gateway-rpc.js";
import type { SessionForceKillResult } from "../gateway/session-force-kill.js";
import { formatErrorMessage } from "../infra/errors.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

type ForceKillResponse = Extract<SessionForceKillResult, { found: true }> & { ok: true };

export async function sessionsForceKillCommand(
  opts: {
    key: string;
    agent?: string;
    timeout?: string;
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
  const signal = getAsyncWorkSignal();
  let result: ForceKillResponse;
  try {
    result = await callGatewayFromCliWithTransport<ForceKillResponse>(
      "sessions.forceKill",
      {
        url: opts.url,
        token: opts.token,
        password: opts.password,
        timeout: opts.timeout ?? null,
        json: opts.json,
      },
      { key: opts.key, ...(agent ? { agentId: agent } : {}) },
      {
        defaultTimeoutMs: 10_000,
        signal,
        ...(opts.url
          ? { useStoredDeviceAuth: true, requiredStoredDeviceAuthScopes: ["operator.admin"] }
          : {}),
      },
    );
  } catch (err) {
    signal?.throwIfAborted();
    rethrowExpectedCliError(err);
    const message = formatErrorMessage(err);
    if (opts.json) {
      writeRuntimeJson(runtime, { ...formatCliJsonFailure(message), key: opts.key });
    } else {
      runtime.error(`Force-kill failed: ${sanitizeTerminalText(message)}`);
    }
    runtime.exit(1);
    return;
  }
  if (opts.json) {
    writeRuntimeJson(runtime, result);
    return;
  }
  runtime.log(
    [
      `Force-killed session ${sanitizeTerminalText(result.sessionKey)}.`,
      `Turns ended: ${result.turnsAborted}. Queued messages dropped: ${result.queuedCancelled}. Subagents told to stop: ${result.subagentsSignalled}.`,
      `Subagent results kept out of the chat: ${result.resultsHeld}.`,
      ...(result.turnsFinishing > 0
        ? [
            "A turn was already saving its result and could not be ended. The session takes new messages once that save finishes. If it stays stuck, restart the Gateway.",
          ]
        : []),
      ...(result.failures.length
        ? [`Some work could not be stopped: ${sanitizeTerminalText(result.failures.join("; "))}`]
        : []),
      "Cleanup continues in the background. Saved history stays readable.",
    ].join("\n"),
  );
}
