import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { resolveSessionStorePathCore, type SessionEntry } from "../../config/sessions.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { shouldPersistAbortCutoff } from "./abort-cutoff.js";
import {
  abortSessionRunTargetWithOutcome,
  captureChannelSessionStop,
  prepareChannelStop,
  stopSubagentsForRequester,
} from "./abort-operation.js";
import { completeAbortRetirements } from "./abort-retirements.js";
import { formatAbortReplyText, resolveAbortReplyOutcome } from "./abort.js";
import { commandReply, defineAuthorizedTextCommand } from "./command-gates.js";
import {
  persistAbortTargetEntry,
  resolveCommandSessionEntryForKey,
} from "./commands-session-store.js";
import type { CommandHandler } from "./commands-types.js";

type AbortTarget = {
  agentId: string;
  entry?: SessionEntry;
  key?: string;
  sessionId?: string;
};

function resolveAbortTarget(params: Parameters<CommandHandler>[0]): AbortTarget {
  const targetSessionKey =
    normalizeOptionalString(params.ctx.CommandTargetSessionKey) || params.sessionKey;
  const resolved = resolveCommandSessionEntryForKey(params.sessionStore, targetSessionKey);
  const entry =
    resolved.entry ??
    (targetSessionKey && targetSessionKey === params.sessionKey ? params.sessionEntry : undefined);
  const key = resolved.key ?? targetSessionKey;
  const agentId = resolveSessionAgentId({
    config: params.cfg,
    sessionKey: key,
    fallbackAgentId: params.agentId,
  });
  return {
    agentId,
    entry: entry ? { ...entry } : undefined,
    key,
    sessionId: entry?.sessionId,
  };
}

function captureAbortTarget(params: Parameters<CommandHandler>[0], abortTarget: AbortTarget) {
  const agentId = resolveSessionAgentId({
    config: params.cfg,
    sessionKey: abortTarget.key ?? params.sessionKey ?? "",
    fallbackAgentId: params.agentId,
  });
  return captureChannelSessionStop({
    key: abortTarget.key,
    sessionId: abortTarget.sessionId,
    agentId,
    resolveGatewayContext:
      readChannelContextGatewayContextResolver(params.rootCtx ?? params.ctx) ??
      getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
    storePath:
      params.storePath ?? resolveSessionStorePathCore(params.cfg.session?.store, { agentId }),
  });
}

async function executeChannelUserStop(params: Parameters<CommandHandler>[0]) {
  const abortTarget = resolveAbortTarget(params);
  const capture = captureAbortTarget(params, abortTarget);
  abortTarget.sessionId = capture.sessionId;
  const retirements: Promise<void>[] = [];
  const assertCurrent = () => {
    if (params.opts?.isCommandTargetCurrent?.sessionSource) {
      params.opts.isCommandTargetCurrent.sessionSource();
      return;
    }
    if (params.opts?.isCommandTargetCurrent?.() === false) {
      throw new Error("The selected session changed before it could be stopped.");
    }
  };
  const request = prepareChannelStop(params.ctx);
  const abortCutoff = shouldPersistAbortCutoff({
    commandSessionKey: params.sessionKey,
    targetSessionKey: abortTarget.key,
  })
    ? request.messageIdentity
    : undefined;
  const current = params.opts?.isCommandTargetCurrent?.();
  if ((typeof current === "boolean" || current === undefined ? current : await current) === false) {
    throw new Error("The selected session changed before it could be stopped.");
  }
  if (request.hasNewerReply(capture)) {
    return commandReply(formatAbortReplyText({ aborted: false }));
  }
  const stop = abortSessionRunTargetWithOutcome({
    capture,
    commandTarget: capture,
    onTargetStopped: params.opts?.isCommandTargetCurrent?.onTargetStopped,
    retirements,
    assertCurrent,
    hookContext: {
      sessionKey: abortTarget.key ?? params.sessionKey ?? "",
      sessionEntry: abortTarget.entry,
      sessionId: abortTarget.sessionId,
      commandSource: params.command.surface,
      senderId: params.command.senderId,
    },
    stop: request,
    recordAbortTarget: async ({ recordCutoff }) => {
      assertCurrent();
      await persistAbortTargetEntry({
        isCurrent: params.opts?.isCommandTargetCurrent,
        entry: abortTarget.entry,
        key: abortTarget.key,
        sessionStore: params.sessionStore,
        storePath: params.storePath,
        abortCutoff: recordCutoff ? abortCutoff : undefined,
      });
    },
    stopChildren: (applyParentStop) =>
      stopSubagentsForRequester({
        cfg: params.cfg,
        notifyStoppedSubagents: true,
        requesterSessionKey: abortTarget.key ?? params.sessionKey,
        requesterAgentId: params.agentId,
        requesterSession:
          abortTarget.entry && abortTarget.sessionId
            ? {
                storePath: resolveSessionStorePathCore(params.cfg.session?.store, {
                  agentId: abortTarget.agentId,
                }),
                sessionId: abortTarget.sessionId,
                lifecycleRevision: abortTarget.entry.lifecycleRevision ?? null,
              }
            : undefined,
        assertCurrent,
        beforeKill: async (sealRootSelection) => {
          sealRootSelection();
          return await applyParentStop();
        },
      }),
  });
  return await completeAbortRetirements(async () => {
    return commandReply(
      formatAbortReplyText(
        resolveAbortReplyOutcome(await stop.completed, params.ctx.CommandCancelledQueuedCount),
      ),
    );
  }, retirements);
}

export const handleStopCommand: CommandHandler = defineAuthorizedTextCommand(
  { label: "/stop", match: (body) => (body === "/stop" ? true : null) },
  executeChannelUserStop,
);
