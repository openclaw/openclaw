import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { normalizeCommandBody } from "../../auto-reply/commands-registry-normalize.js";
import { parseSlashCommandOrNull } from "../../auto-reply/reply/commands-slash-parse.js";
import { parseConfigCommand } from "../../auto-reply/reply/config-commands.js";
import { parseDebugCommand } from "../../auto-reply/reply/debug-commands.js";
import { logVerbose } from "../../globals.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  isSessionRunActiveForKey,
  resolveActiveSessionRunId,
} from "../../sessions/session-controller.queries.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../../sessions/session-controller.target.js";
import { waitForSessionRunIdle } from "../../sessions/session-controller.wait.js";
import { getConfigValueAtPath, parseConfigPath, setConfigValueAtPath } from "../config-paths.js";
import { REDACTED_SENTINEL } from "../redact-sentinel.js";
import { CommandTranscriptDestinationChangedError } from "./command-transcript-destination-error.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { appendAssistantMessageToSessionTranscript } from "./transcript.js";

export function scopeCommandTranscriptId(
  messageId: string,
  context: { channelId?: string; accountId?: string; conversationId?: string },
): string;
export function scopeCommandTranscriptId(
  messageId: string | undefined,
  context: { channelId?: string; accountId?: string; conversationId?: string },
): string | undefined;
export function scopeCommandTranscriptId(
  messageId: string | undefined,
  context: { channelId?: string; accountId?: string; conversationId?: string },
): string | undefined {
  return messageId
    ? JSON.stringify([
        context.channelId ?? "",
        context.accountId ?? "",
        context.conversationId ?? "",
        messageId,
      ])
    : undefined;
}

async function redactConfigCommandInput(text: string): Promise<string> {
  const name = parseSlashCommandOrNull(text, "/config") ? "/config" : "/debug";
  const action = parseSlashCommandOrNull(text, name);
  if (action?.action !== "set") {
    return text;
  }
  const command = name === "/config" ? parseConfigCommand(text) : parseDebugCommand(text);
  if (command?.action !== "set") {
    return `${name} set ${REDACTED_SENTINEL}`;
  }
  const path = parseConfigPath(command.path);
  if (!path.ok) {
    return `${name} set ${REDACTED_SENTINEL}`;
  }
  const [{ redactConfigObject }, { loadGatewayConfigRedactionHints }] = await Promise.all([
    import("../redact-snapshot.js"),
    import("../runtime-schema.js"),
  ]);
  const preview: Record<string, unknown> = {};
  setConfigValueAtPath(preview, path.path, command.value);
  const redacted = redactConfigObject(preview, loadGatewayConfigRedactionHints());
  return `${name} set ${command.path}=${JSON.stringify(getConfigValueAtPath(redacted, path.path))}`;
}

function redactCommandTranscriptText(commandText: string, text: string): string {
  const withoutCodes = text.replace(
    /\b((?:device|pairing|verification|login|setup)\s+code|code)\s*:\s*(?:<code>)?[^\s<]+(?:<\/code>)?/gi,
    "$1: [login code redacted]",
  );
  const withoutPairingPayload = /^\/pair(?:@\S+)?(?:\s|$)/i.test(commandText)
    ? withoutCodes.replace(/\beyJ[A-Za-z0-9_-]{32,}={0,2}\b/g, "[pairing code redacted]")
    : withoutCodes;
  return withoutPairingPayload.replace(/https?:\/\/[^\s<>]+/gi, (url) =>
    /^\/login(?:@\S+)?(?:\s|$)/i.test(commandText) ||
    /[?&](?:[\w-]*token|state|code|user_code|device_code|secret|key)=/i.test(url)
      ? "[login URL redacted]"
      : url,
  );
}

function normalizeCommandTranscriptText(commandText: string): string {
  return normalizeCommandBody(commandText, {
    targetedCommandMode: "pre-identity",
    preserveArguments: true,
  }).trim();
}

function isEphemeralCommandTranscript(commandText: string): boolean {
  return /^\/(?:btw|side)(?:@\S+)?(?:\s|$)/i.test(commandText);
}

export async function prepareCommandTranscriptInput(
  rawCommandText: string,
): Promise<string | undefined> {
  const commandText = normalizeCommandTranscriptText(rawCommandText);
  if (!commandText || isEphemeralCommandTranscript(commandText)) {
    return undefined;
  }
  return redactCommandTranscriptText(commandText, await redactConfigCommandInput(commandText));
}

export function prepareCommandTranscriptReply(rawCommandText: string, replyText: string): string {
  return redactCommandTranscriptText(normalizeCommandTranscriptText(rawCommandText), replyText);
}

type CommandExchangeOwnerParams = Pick<
  Parameters<typeof appendAssistantMessageToSessionTranscript>[0],
  "agentId" | "sessionKey" | "storePath" | "config" | "contextFreeCommand" | "expectedWriterRunId"
>;

type CommandExchangeParams = CommandExchangeOwnerParams &
  Pick<
    Parameters<typeof appendAssistantMessageToSessionTranscript>[0],
    "expectedSessionId" | "expectedLifecycleRevision" | "assertCurrent" | "beforeMessageWrite"
  > & {
    commandText: string;
    replyText: string;
    commandId: string;
    replyId: string;
    commandInputCommitted?: boolean;
  };

export function recordCommittedCommandExchange(params: CommandExchangeParams) {
  return recordCommandExchange(params);
}

const MAX_DEFERRED_COMMAND_EXCHANGE_WAITS = 8;

type DeferredTranscriptRunParams = CommandExchangeOwnerParams & {
  persistDeferredInput?: () => Promise<unknown>;
  onDeferredSettled?: () => void;
};

function resolveExchangeTarget(params: CommandExchangeOwnerParams): SessionTarget | undefined {
  const sessionKey = params.sessionKey.trim();
  try {
    const agentId =
      params.agentId?.trim() ||
      resolveAgentIdFromSessionKey(
        sessionKey,
        params.config ? resolveDefaultAgentId(params.config) : undefined,
      );
    const storeScope =
      params.storePath ?? resolveSessionStorePathCore(params.config?.session?.store, { agentId });
    return captureSessionTarget({ storeScope, sessionKey, agentId });
  } catch {
    return undefined;
  }
}

function shouldDeferUntilActiveTurnSettles(
  params: CommandExchangeOwnerParams,
  target: SessionTarget | undefined,
): boolean {
  if (params.contextFreeCommand === true || params.expectedWriterRunId) {
    return false;
  }
  const sessionKey = params.sessionKey.trim();
  try {
    if (target) {
      return (
        resolveActiveSessionRunId(sessionKey, target, { executionStartedOnly: true }) !== undefined
      );
    }
  } catch {}
  return isSessionRunActiveForKey(sessionKey);
}

async function recordDeliveredCommandExchangeNow(params: CommandExchangeParams) {
  try {
    return await recordCommandExchange(params);
  } catch {
    logVerbose("Command transcript recording failed after delivery");
    return { ok: false as const, reason: "transcript recording failed" };
  }
}

async function commitAcknowledgedCommandInput(
  params: DeferredTranscriptRunParams,
): Promise<unknown> {
  if (!params.persistDeferredInput) {
    return {};
  }
  return (await params.persistDeferredInput()) ?? undefined;
}

async function runAfterActiveTurnSettles(
  params: CommandExchangeOwnerParams,
  target: SessionTarget | undefined,
  run: () => Promise<unknown>,
) {
  for (let attempt = 0; attempt < MAX_DEFERRED_COMMAND_EXCHANGE_WAITS; attempt += 1) {
    await waitForSessionRunIdle(params.sessionKey, undefined, target ? { target } : undefined);
    if (!shouldDeferUntilActiveTurnSettles(params, target)) {
      return await run();
    }
  }
  logVerbose("Command transcript recording skipped: session stayed busy after delivery");
  return { ok: false as const, reason: "session stayed busy" };
}

export type DeferredCommandExchangeOutcome =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "deferred queue full"
        | "acknowledged input did not persist"
        | "session stayed busy"
        | "destination changed"
        | "transcript recording failed";
    };

const MAX_DEFERRED_GATEWAY_EXCHANGES_PER_SESSION = 32;
const deferredGatewayExchangeTail = new Map<string, Promise<unknown>>();
const deferredGatewayExchangeDepth = new Map<string, number>();

function deferredGatewayExchangeKey(
  params: CommandExchangeOwnerParams,
  target: SessionTarget | undefined,
): string {
  return target
    ? `${target.storeScope}\u0000${target.sessionKey}\u0000${target.agentId ?? ""}`
    : `${params.storePath ?? ""}\u0000${params.sessionKey.trim()}`;
}

function isDeferredCommandExchangeOutcome(value: unknown): value is DeferredCommandExchangeOutcome {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { ok?: unknown }).ok === "boolean"
  );
}

export function deferGatewayTranscriptAppendAfterActiveTurn(
  params: DeferredTranscriptRunParams,
  append: (receipt: unknown) => Promise<unknown>,
): Promise<DeferredCommandExchangeOutcome> {
  const target = resolveExchangeTarget(params);
  const queueKey = deferredGatewayExchangeKey(params, target);
  const pending = deferredGatewayExchangeDepth.get(queueKey) ?? 0;
  if (pending >= MAX_DEFERRED_GATEWAY_EXCHANGES_PER_SESSION) {
    logVerbose("Command transcript recording skipped: deferred queue full");
    params.onDeferredSettled?.();
    return Promise.resolve({ ok: false, reason: "deferred queue full" });
  }
  deferredGatewayExchangeDepth.set(queueKey, pending + 1);
  const previous = deferredGatewayExchangeTail.get(queueKey) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async (): Promise<DeferredCommandExchangeOutcome> => {
      try {
        const outcome = await runAfterActiveTurnSettles(params, target, async () => {
          const receipt = await commitAcknowledgedCommandInput(params);
          if (!receipt) {
            logVerbose("Command transcript recording skipped: acknowledged input did not persist");
            return { ok: false as const, reason: "acknowledged input did not persist" as const };
          }
          return await append(receipt);
        });
        return isDeferredCommandExchangeOutcome(outcome) ? outcome : { ok: true };
      } catch (error) {
        if (error instanceof CommandTranscriptDestinationChangedError) {
          return { ok: false, reason: "destination changed" };
        }
        logVerbose("Command transcript recording failed after delivery");
        return { ok: false, reason: "transcript recording failed" };
      } finally {
        params.onDeferredSettled?.();
      }
    });
  deferredGatewayExchangeTail.set(queueKey, run);
  const forget = () => {
    const remaining = (deferredGatewayExchangeDepth.get(queueKey) ?? 1) - 1;
    if (remaining <= 0) {
      deferredGatewayExchangeDepth.delete(queueKey);
    } else {
      deferredGatewayExchangeDepth.set(queueKey, remaining);
    }
    if (deferredGatewayExchangeTail.get(queueKey) === run) {
      deferredGatewayExchangeTail.delete(queueKey);
    }
  };
  void run.then(forget, forget);
  return run;
}

export function shouldDeferDeliveredCommandExchange(params: CommandExchangeOwnerParams): boolean {
  const target = resolveExchangeTarget(params);
  if (shouldDeferUntilActiveTurnSettles(params, target)) {
    return true;
  }
  return deferredGatewayExchangeTail.has(deferredGatewayExchangeKey(params, target));
}

export async function recordDeliveredCommandExchange(params: CommandExchangeParams) {
  const target = resolveExchangeTarget(params);
  if (shouldDeferUntilActiveTurnSettles(params, target)) {
    void runAfterActiveTurnSettles(params, target, () =>
      recordDeliveredCommandExchangeNow(params),
    ).catch(() => {
      logVerbose("Command transcript recording failed after delivery");
    });
    return { ok: false as const, reason: "deferred until the active turn settles" };
  }
  return recordDeliveredCommandExchangeNow(params);
}

async function recordCommandExchange(params: CommandExchangeParams) {
  const commandText = normalizeCommandTranscriptText(params.commandText);
  if (isEphemeralCommandTranscript(commandText)) {
    return { ok: false as const, reason: "ephemeral command" };
  }
  return appendAssistantMessageToSessionTranscript({
    ...params,
    text: redactCommandTranscriptText(commandText, params.replyText),
    ...(params.commandInputCommitted
      ? {}
      : {
          command: {
            text: redactCommandTranscriptText(
              commandText,
              await redactConfigCommandInput(commandText),
            ),
            idempotencyKey: `command-input:${params.commandId}`,
          },
        }),
    idempotencyKey: `command-reply:${params.commandId}:${params.replyId}`,
  });
}
