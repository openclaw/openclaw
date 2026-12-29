import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { formatCliJsonFailure, rethrowExpectedCliError } from "../cli/failure-output.js";
import { callGatewayFromCliWithTransport } from "../cli/gateway-rpc.js";
import type { SessionForceKillReceipt } from "../gateway/session-force-kill.js";
import { formatErrorMessage } from "../infra/errors.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

type ForceKillResponse = Extract<SessionForceKillReceipt, { found: true }> & { ok: true };

const FORCE_KILL_RECEIPT_COUNTS = [
  "subagentsSignalled",
  "subagentsPending",
  "turnsSignalled",
  "turnsFinishing",
  "turnsReleasing",
  "runsStopped",
  "queuedCancelled",
  "resultsPending",
] as const;

function assertForceKillReceipt(result: unknown): asserts result is ForceKillResponse {
  if (
    !isRecord(result) ||
    result.ok !== true ||
    result.found !== true ||
    typeof result.sessionKey !== "string" ||
    (result.storeUnanswered !== undefined && result.storeUnanswered !== true) ||
    !isStringArray(result.failures) ||
    !FORCE_KILL_RECEIPT_COUNTS.every((field) => typeof result[field] === "number")
  ) {
    throwExpectedCliError(
      "The Gateway returned an invalid sessions.forceKill receipt, so the outcome could not be confirmed. Force-kill may already have stopped work and dropped queued messages. Check the target session before retrying.",
    );
  }
}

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
  assertForceKillReceipt(result);
  if (opts.json) {
    writeRuntimeJson(runtime, result);
    return;
  }
  runtime.log(
    [
      `Force-kill sent to session ${sanitizeTerminalText(result.sessionKey)}.`,
      ...(result.storeUnanswered
        ? [
            "The session store didn't answer, so force-kill acted on the session's running turn and also dropped its queued messages.",
          ]
        : []),
      `Turns told to stop: ${result.turnsSignalled}. Queued messages dropped: ${result.queuedCancelled}. Subagents told to stop: ${result.subagentsSignalled}.`,
      ...(result.subagentsPending > 0
        ? [
            `Subagents left to the background cleanup: ${result.subagentsPending}. Use Stop if they keep running.`,
          ]
        : []),
      `Finished subagent results not yet in the chat: ${result.resultsPending}. Cleanup tries to drop them in the background.`,
      ...(result.turnsReleasing > 0
        ? [`Turns already told to stop that still hold the session: ${result.turnsReleasing}.`]
        : []),
      ...(result.turnsFinishing > 0
        ? [`Turns already finishing that could not be stopped: ${result.turnsFinishing}.`]
        : []),
      ...(result.failures.length
        ? [`Some work could not be stopped: ${sanitizeTerminalText(result.failures.join("; "))}`]
        : []),
      "The session takes new messages once its turns let go. If it stays stuck, restart the Gateway.",
    ].join("\n"),
  );
}
