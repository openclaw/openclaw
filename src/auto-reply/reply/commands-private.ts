import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { isSharedMainDmSession } from "../../config/sessions/private-session.js";
import { deleteSessionEntryLifecycle } from "../../config/sessions/session-accessor.js";
import { captureExternalSessionCommitGuard } from "../../config/sessions/session-source-authority.js";
import type {
  CreatedGatewaySession,
  CreateGatewaySessionResult,
} from "../../gateway/session-create-service.types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isGenericCurrentConversationBindingRecord } from "../../infra/outbound/current-conversation-bindings.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import type {
  ConversationRef,
  SessionBindingBindInput,
  SessionBindingRecord,
} from "../../infra/outbound/session-binding.types.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { commandReply, defineAuthorizedTextCommand, matchCommandPrefix } from "./command-gates.js";
import type {
  CommandHandler,
  CommandHandlerResult,
  HandleCommandsParams,
} from "./commands-types.js";
import { resolveConversationBindingContextFromMessage } from "./conversation-binding-input.js";

const log = createSubsystemLogger("private-session");

const PRIVATE_ON_REPLY =
  "Started a private session. I can still use what I remember. OpenClaw's own memory features won't save what's said here, and other sessions can't search it. Shell commands, and some agent runtimes' own file tools, can still save it to files, including memory files: https://docs.openclaw.ai/concepts/private-sessions";
const PRIVATE_OFF_REPLY = "Private session closed and sealed.";
const PRIVATE_OFF_FRESH_REPLY = `${PRIVATE_OFF_REPLY} Started a fresh normal session.`;
const PRIVATE_OFF_RETURN_REPLY = `${PRIVATE_OFF_REPLY} This conversation is back on the session it used before /private on.`;
const PRIVATE_OFF_EXPIRED_REPLY = `${PRIVATE_OFF_REPLY} The session this conversation used before /private on has timed out, so new messages go to its usual session.`;
const PRIVATE_STATUS_REPLY =
  "This session is private: OpenClaw's own memory features won't save it, and other sessions can't search it. Shell commands, and some agent runtimes' own file tools, can still save it to files, including memory files: https://docs.openclaw.ai/concepts/private-sessions. Send /private off to leave it.";
const RETURN_SESSION_KEY = "privateReturnSessionKey";
const RETURN_BINDING = "privateReturnBinding";
const NOT_PRIVATE_REPLY =
  "This session is not private. Send /private on to start a private session.";
const UNAVAILABLE_REPLY =
  "/private isn't available here: OpenClaw can't move this conversation to a separate session. Your current session is unchanged. Use /private in a DM on a channel that supports it, such as Telegram, Discord or Matrix.";
const UNKNOWN_ROUTE_REPLY =
  "This conversation may already use the new private session, or start using it after the Gateway restarts. Send /private on again to finish, or restart the Gateway and then check with /private status.";
const UNKNOWN_EXIT_REPLY =
  "This conversation may already be back on its normal session, or return to it after the Gateway restarts, so don't rely on it being private. Send /private off again to finish leaving, or restart the Gateway and then check with /private status.";
const UNKNOWN_EXIT_RESET_REPLY = `${UNKNOWN_EXIT_REPLY} Your normal session was reset, so it starts fresh.`;
const UNKNOWN_EXIT_NOT_RESET_REPLY = `${UNKNOWN_EXIT_REPLY} Your normal session was not reset; send /new there to start fresh.`;
const STILL_PRIVATE_REPLY = "This session is still private.";
const NOT_DURABLE_REPLY =
  "/private isn't available here: this channel can't keep a private conversation separate after the Gateway restarts. Your current session is unchanged. Use /private in a DM on a channel that supports it, such as Telegram, Discord or Matrix.";
const SHARED_MAIN_REPLY =
  "/private needs a separate DM session, and this DM uses a shared one. Ask the Gateway owner to set `session.dmScope` to `per-channel-peer`, or to change this DM's route if it names a shared session.";
const SHARED_ROUTE_REPLY =
  "/private needs a separate DM session, and this DM is routed to a shared one. Ask the Gateway owner to route it to its own session.";

export const handlePrivateCommand: CommandHandler = defineAuthorizedTextCommand(
  { label: "/private", match: (body) => matchCommandPrefix(body, "/private") },
  async (params, rawMode) => {
    const mode = rawMode.trim().toLowerCase();
    if (mode !== "" && mode !== "on" && mode !== "off" && mode !== "status") {
      return commandReply("Usage: /private on|off|status");
    }
    if (params.isGroup) {
      return commandReply("/private works only in direct messages.");
    }
    if (
      isSharedMainDmSession({
        cfg: params.cfg,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
      })
    ) {
      return commandReply(dmScopeCanSeparate(params) ? SHARED_MAIN_REPLY : SHARED_ROUTE_REPLY);
    }
    const isPrivate = params.sessionEntry?.privateSession === true;
    if (mode === "" || mode === "status") {
      return commandReply(isPrivate ? PRIVATE_STATUS_REPLY : NOT_PRIVATE_REPLY);
    }
    if (mode === "off" && !isPrivate) {
      return commandReply(NOT_PRIVATE_REPLY);
    }
    if (mode === "on" && isPrivate) {
      return commandReply(PRIVATE_STATUS_REPLY);
    }
    const conversation = resolveConversationBindingContextFromMessage({
      cfg: params.cfg,
      ctx: params.ctx,
      commandTo: params.command.to,
    });
    const capabilities = conversation
      ? getSessionBindingService().getCapabilities(conversation)
      : undefined;
    if (
      !conversation ||
      (mode === "on" &&
        !(
          capabilities?.bindSupported &&
          capabilities.unbindSupported &&
          capabilities.placements.includes("current")
        ))
    ) {
      return commandReply(UNAVAILABLE_REPLY);
    }
    if (mode === "on" && capabilities?.durable !== true) {
      return commandReply(NOT_DURABLE_REPLY);
    }
    return mode === "on"
      ? await startPrivateSession(params, conversation)
      : await closePrivateSession(params, conversation);
  },
);

function dmScopeCanSeparate({ cfg, sessionKey }: HandleCommandsParams): boolean {
  const routedToGlobal =
    sessionKey.trim().toLowerCase() === "global" && cfg.session?.scope !== "global";
  return (cfg.session?.dmScope ?? "main") === "main" && !routedToGlobal;
}

function senderAssertion(params: HandleCommandsParams): () => void {
  return () => {
    params.command.assertAuthorizedCurrent?.();
    params.commandInvocationSignal?.throwIfAborted();
    params.opts?.abortSignal?.throwIfAborted();
  };
}

async function startPrivateSession(
  params: HandleCommandsParams,
  conversation: ConversationRef,
): Promise<CommandHandlerResult> {
  const bindings = getSessionBindingService();
  const previous = await bindings.resolveByConversationAsync(conversation);
  const { createGatewaySession } = await import("../../gateway/session-create-service.js");
  const operatorAuthority = params.opts?.operatorAuthority;
  const assertCurrent = senderAssertion(params);
  let created: CreateGatewaySessionResult;
  try {
    created = await createGatewaySession({
      cfg: params.cfg,
      ...(operatorAuthority
        ? { operatorAuthority: Promise.resolve({ authority: operatorAuthority }) }
        : {}),
      key: `agent:${params.agentId}:private:${randomUUID()}`,
      agentId: params.agentId,
      displayName: "Private session",
      privateSession: true,
      commandSource: `${conversation.channel}:private`,
      creation: {
        via: "channel",
        actor: operatorAuthority
          ? { type: "human", source: "profile", id: operatorAuthority.profileId }
          : { type: "human", source: "channel", id: params.command.senderId },
        ...(operatorAuthority?.rolePolicy?.sandboxRequired ? { sandbox: "required" as const } : {}),
      },
      commitGuard: captureExternalSessionCommitGuard(assertCurrent),
    });
  } catch (error) {
    return failedSwitch("on", formatErrorMessage(error), "Your current session is unchanged.");
  }
  if (!created.ok) {
    return failedSwitch("on", created.error.message, "Your current session is unchanged.");
  }
  try {
    await bindings.bind({
      targetSessionKey: created.key,
      targetKind: "session",
      placement: "current",
      conversation,
      metadata: {
        boundBy: params.command.senderId,
        ...(previous
          ? { [RETURN_BINDING]: returnBindingOf(previous) }
          : { [RETURN_SESSION_KEY]: params.sessionKey }),
      },
      lifetime: { idleTimeoutMs: 0, maxAgeMs: 0 },
      requireDurable: true,
      assertCurrent,
    });
  } catch (error) {
    const route = await routeAfterFailure(conversation, created.key, error);
    if (route === "unknown") {
      return failedSwitch("on", formatErrorMessage(error), UNKNOWN_ROUTE_REPLY);
    }
    if (route === "normal") {
      await deleteUnboundPrivateSession(params, created);
      return failedSwitch("on", formatErrorMessage(error), "Your current session is unchanged.");
    }
  }
  return commandReply(PRIVATE_ON_REPLY);
}

async function routeAfterFailure(
  conversation: ConversationRef,
  privateSessionKey: string,
  error: unknown,
): Promise<"private" | "normal" | "unknown"> {
  if (hasSqliteWorkerOutcomeUnknown(error)) {
    return "unknown";
  }
  try {
    const route = await getSessionBindingService().inspectByConversationAsync(conversation);
    if (route.status === "unavailable") {
      return "unknown";
    }
    return route.binding?.targetSessionKey === privateSessionKey ? "private" : "normal";
  } catch {
    return "unknown";
  }
}

async function deleteUnboundPrivateSession(
  params: HandleCommandsParams,
  created: Pick<CreatedGatewaySession, "key" | "agentId" | "entry">,
): Promise<void> {
  try {
    const result = await deleteSessionEntryLifecycle({
      agentId: created.agentId,
      archiveTranscript: false,
      deleteTranscriptWithoutArchive: true,
      expectedSessionId: created.entry.sessionId,
      expectedLifecycleRevision: created.entry.lifecycleRevision,
      storePath: resolveSessionStorePathCore(params.cfg.session?.store, {
        agentId: created.agentId,
      }),
      target: { canonicalKey: created.key, storeKeys: [created.key] },
    });
    if (!result.deleted) {
      log.warn(`unbound private session ${created.key} kept: it changed before cleanup`);
    }
  } catch (error) {
    log.warn(`unbound private session ${created.key} kept: ${formatErrorMessage(error)}`);
  }
}

export function isPrivateDmRoute(binding: SessionBindingRecord | null | undefined): boolean {
  return Boolean(binding?.metadata?.[RETURN_BINDING] ?? binding?.metadata?.[RETURN_SESSION_KEY]);
}

export async function closePrivateSession(
  params: HandleCommandsParams,
  conversation: ConversationRef,
): Promise<CommandHandlerResult> {
  const bindings = getSessionBindingService();
  const assertCurrent = senderAssertion(params);
  const bound = await bindings.resolveByConversationAsync(conversation);
  const returnBinding = readReturnBinding(bound?.metadata?.[RETURN_BINDING]);
  const returnSessionKey = bound?.metadata?.[RETURN_SESSION_KEY];
  const removeRoute = async () => {
    if (!bound) {
      return;
    }
    const removed = await bindings.unbind({
      bindingId: bound.bindingId,
      scope: bound.conversation,
      reason: "private-off",
      requireDurable: true,
      assertCurrent,
    });
    if (!removed.some((record) => record.bindingId === bound.bindingId)) {
      throw new Error("the private route could not be removed");
    }
  };
  if (
    bound &&
    !returnBinding &&
    typeof returnSessionKey === "string" &&
    !isSharedMainDmSession({
      cfg: params.cfg,
      agentId: params.agentId,
      sessionKey: returnSessionKey,
    })
  ) {
    return await resetAndLeave(params, conversation, returnSessionKey, bound, removeRoute);
  }
  try {
    const restored = returnBinding && withRemainingLifetime(returnBinding, Date.now());
    if (restored) {
      await restoreBinding(conversation, restored, assertCurrent);
      return commandReply(PRIVATE_OFF_RETURN_REPLY);
    }
    await removeRoute();
  } catch (error) {
    const route = await routeAfterFailure(
      conversation,
      bound?.targetSessionKey ?? params.sessionKey,
      error,
    );
    if (route !== "normal") {
      return failedExit(route, formatErrorMessage(error));
    }
    return commandReply(PRIVATE_OFF_REPLY);
  }
  return commandReply(returnBinding ? PRIVATE_OFF_EXPIRED_REPLY : PRIVATE_OFF_REPLY);
}

async function resetAndLeave(
  params: HandleCommandsParams,
  conversation: ConversationRef,
  returnSessionKey: string,
  bound: SessionBindingRecord,
  removeRoute: () => Promise<void>,
): Promise<CommandHandlerResult> {
  let unconfirmed: string | undefined;
  try {
    await removeRoute();
  } catch (error) {
    const route = await routeAfterFailure(conversation, bound.targetSessionKey, error);
    if (route === "private") {
      return failedExit(route, formatErrorMessage(error));
    }
    if (route === "unknown") {
      unconfirmed = formatErrorMessage(error);
    }
  }
  const resetReply = () =>
    unconfirmed === undefined
      ? commandReply(PRIVATE_OFF_FRESH_REPLY)
      : failedSwitch("off", unconfirmed, UNKNOWN_EXIT_RESET_REPLY);
  const { performGatewaySessionReset } = await import("../../gateway/session-reset-service.js");
  let committed = false;
  let reason: string;
  try {
    const reset = await performGatewaySessionReset({
      key: returnSessionKey,
      agentId: params.agentId,
      ...(params.opts?.operatorAuthority
        ? { operatorAuthority: params.opts.operatorAuthority }
        : { operatorRoleActor: { kind: "system" as const } }),
      assertCurrent: senderAssertion(params),
      reason: "new",
      commandSource: `${conversation.channel}:private-off`,
      onCommitted: () => {
        committed = true;
      },
    });
    if (reset.ok) {
      return resetReply();
    }
    reason = reset.error.message;
  } catch (error) {
    reason = formatErrorMessage(error);
  }
  if (committed) {
    return resetReply();
  }
  try {
    await restoreBinding(conversation, returnBindingOf(bound));
  } catch (error) {
    const route = await routeAfterFailure(conversation, bound.targetSessionKey, error);
    if (route === "private") {
      return failedExit(route, reason);
    }
    if (route === "unknown") {
      return failedSwitch("off", reason, UNKNOWN_EXIT_NOT_RESET_REPLY);
    }
    return failedSwitch(
      "off",
      reason,
      "This conversation is back on its normal session, which was not reset.",
    );
  }
  return failedExit("private", reason);
}

type ReturnBinding = Pick<SessionBindingRecord, "targetSessionKey" | "targetKind" | "metadata"> & {
  boundAt?: number;
  builtIn?: true;
  expiresAt?: number;
  ttlMs?: number;
  lifetime?: SessionBindingBindInput["lifetime"];
};

function returnBindingOf(record: SessionBindingRecord): ReturnBinding {
  const {
    lastActivityAt: _lastActivityAt,
    webhookId: _webhookId,
    webhookToken: _webhookToken,
    ...metadata
  } = record.metadata ?? {};
  const target = {
    targetSessionKey: record.targetSessionKey,
    targetKind: record.targetKind,
    boundAt: record.boundAt,
  };
  if (isGenericCurrentConversationBindingRecord(record)) {
    return {
      ...target,
      builtIn: true,
      ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
      metadata,
    };
  }
  const { idleTimeoutMs, maxAgeMs, ...ownMetadata } = metadata;
  return {
    ...target,
    lifetime: readLifetime({ idleTimeoutMs, maxAgeMs }),
    metadata: ownMetadata,
  };
}

function readLifetime(value: Record<string, unknown>): NonNullable<ReturnBinding["lifetime"]> {
  const { idleTimeoutMs, maxAgeMs } = value;
  return {
    ...(typeof idleTimeoutMs === "number" ? { idleTimeoutMs } : {}),
    ...(typeof maxAgeMs === "number" ? { maxAgeMs } : {}),
  };
}

function readReturnBinding(value: unknown): ReturnBinding | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { targetSessionKey, targetKind, metadata, boundAt, builtIn, expiresAt, lifetime } = value;
  return typeof targetSessionKey === "string" &&
    (targetKind === "session" || targetKind === "subagent")
    ? {
        targetSessionKey,
        targetKind,
        ...(typeof boundAt === "number" ? { boundAt } : {}),
        ...(builtIn === true ? { builtIn: true as const } : {}),
        ...(typeof expiresAt === "number" ? { expiresAt } : {}),
        ...(isRecord(lifetime) ? { lifetime: readLifetime(lifetime) } : {}),
        ...(isRecord(metadata) ? { metadata } : {}),
      }
    : undefined;
}

function withRemainingLifetime(binding: ReturnBinding, now: number): ReturnBinding | undefined {
  if (binding.builtIn) {
    if (binding.expiresAt === undefined) {
      return binding;
    }
    const remainingMs = binding.expiresAt - now;
    return remainingMs > 0 ? { ...binding, ttlMs: remainingMs } : undefined;
  }
  const maxAgeMs = binding.lifetime?.maxAgeMs;
  if (maxAgeMs === undefined || maxAgeMs <= 0 || binding.boundAt === undefined) {
    return binding;
  }
  const remainingMs = binding.boundAt + maxAgeMs - now;
  return remainingMs > 0
    ? { ...binding, lifetime: { ...binding.lifetime, maxAgeMs: remainingMs } }
    : undefined;
}

async function restoreBinding(
  conversation: ConversationRef,
  binding: ReturnBinding,
  assertCurrent?: () => void,
) {
  const { boundAt: _boundAt, builtIn: _builtIn, expiresAt: _expiresAt, ...input } = binding;
  await getSessionBindingService().bind({
    ...input,
    placement: "current",
    conversation,
    requireDurable: true,
    assertCurrent,
  });
}

function failedExit(route: "private" | "unknown", reason: string): CommandHandlerResult {
  return failedSwitch(
    "off",
    reason,
    route === "private" ? STILL_PRIVATE_REPLY : UNKNOWN_EXIT_REPLY,
  );
}

function failedSwitch(mode: "on" | "off", reason: string, state: string): CommandHandlerResult {
  return commandReply(
    `Could not complete /private ${mode}: ${reason.replace(/\.$/, "")}. ${state}`,
  );
}
