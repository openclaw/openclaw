import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readAdmittedUnlinkedChannelRequester } from "../../auto-reply/requester-profile.js";
import { getRuntimeConfig } from "../../config/config.js";
import {
  resolveSessionOpeningReceipt,
  runSessionOpeningCreationOnce,
} from "../../gateway/message-action-turn-capability.js";
import { jsonResult, readToolStringParam, ToolInputError, type AnyAgentTool } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { runWithScopedSessionAccess } from "./scoped-session-access.js";
import { SessionsCreateToolSchema } from "./sessions-create-tool-schema.js";
import type { SessionsSpawnToolOptions } from "./sessions-spawn-options.js";
import { createSessionsSpawnTool } from "./sessions-spawn-tool.js";

/**
 * Independent sessions are created by the visible-spawn owner, so the caller
 * attribution, admission, and containment inheritance match
 * sessions_spawn(visible: true). Only supervision differs: no run registration,
 * completion event, or yield expectation.
 */
export function createSessionsCreateTool(opts?: SessionsSpawnToolOptions): AnyAgentTool {
  return {
    label: "New session",
    name: "sessions_create",
    description:
      "Create a persistent visible session only for user-requested independent sessions, tasks, or standalone recurring automations. For a channel session opener, pass parentMessageId from the top-level root sent earlier in this turn after sending its first thread reply; the root text must exactly equal label. Ordinary helper delegation and unrequested follow-ups do not authorize creation. For standalone recurring automation, create an idle named session, then schedule against its returned sessionKey. Omit message for idle; supply it to start work. Inherits this conversation's sandbox, tool, and permission limits; not a supervised child or transcript fork. Returns sessionKey, sessionId, runStarted and, when available, runId or runError. Startup failure leaves the session available. No child completion event or yield expectation.",
    parameters: SessionsCreateToolSchema,
    execute: async (toolCallId, rawArgs, signal) => {
      const params = asOptionalRecord(rawArgs);
      if (!params) {
        throw new ToolInputError("sessions_create requires an object");
      }
      const unknown = Object.keys(params).filter(
        (key) => !Object.hasOwn(SessionsCreateToolSchema.properties, key),
      );
      if (unknown.length) {
        throw new ToolInputError("sessions_create does not accept: " + unknown.join(", "));
      }
      // Spawn treats non-string destination values as absent; reject them like sessions.create.
      for (const key of ["label", "agentId", "cwd", "group", "model"]) {
        if (params[key] !== undefined) {
          readToolStringParam(params, key, { required: true });
        }
      }
      const { message: _message, parentMessageId: _parentMessageId, ...destination } = params;
      const caller = getGatewayToolCallerIdentity();
      const parentMessageId = readToolStringParam(params, "parentMessageId");
      let opening:
        | { parentSessionKey: string; parentSessionId: string; messageId: string }
        | undefined;
      if (parentMessageId) {
        if (opts?.senderIsOwner !== true) {
          throw new ToolInputError(
            "Opening a channel-root session requires an authenticated owner request.",
          );
        }
        const runId = opts?.requesterTurnRunId?.trim();
        const sessionKey = opts?.agentSessionKey?.trim();
        const token = opts?.messageActionTurnCapability?.trim();
        if (!runId || !sessionKey || !token) {
          throw new ToolInputError(
            "parentMessageId requires a current channel turn with a provider-confirmed root receipt.",
          );
        }
        const receipt = resolveSessionOpeningReceipt({
          token,
          agentId: caller?.agentId ?? opts?.requesterAgentIdOverride ?? "",
          runId,
          sessionKey,
          sessionId: opts?.expectedParentSessionId,
          messageId: parentMessageId,
        });
        if (!receipt) {
          throw new ToolInputError(
            "The top-level root receipt is unavailable in this turn. Inspect the existing root before retrying; do not send a replacement.",
          );
        }
        if (!receipt.firstReplyConfirmed) {
          throw new ToolInputError(
            "Send the first reply in the new root thread before creating its persistent session.",
          );
        }
        const label = readToolStringParam(params, "label", { required: true });
        if (label !== receipt.title) {
          throw new ToolInputError(
            "sessions_create.label must exactly equal the root message text.",
          );
        }
        opening = {
          parentSessionKey: receipt.parentSessionKey,
          parentSessionId: receipt.parentSessionId,
          messageId: receipt.messageId,
        };
      }
      // An unlinked source has no person to select. Ignore only this stray model selector,
      // never a linked participant refusal or a missing/revoked requester context.
      const unlinkedRequester = readAdmittedUnlinkedChannelRequester(
        caller?.operationalRunInstance,
      );
      if (
        readToolStringParam(params, "user") !== undefined &&
        !caller?.operatorAuthority &&
        unlinkedRequester
      ) {
        unlinkedRequester();
        delete destination.user;
      }
      const message =
        params.message === undefined
          ? undefined
          : readToolStringParam(params, "message", { required: true, trim: false });
      if (message !== undefined && !message.trim()) {
        throw new ToolInputError("message must not be blank");
      }
      const spawn = createSessionsSpawnTool({
        ...opts,
        ...(opening ? { independentParentSessionKey: opening.parentSessionKey } : {}),
        independent: true,
      });
      const dispatch = () =>
        spawn.execute(
          toolCallId,
          { ...destination, visible: true, ...(message !== undefined ? { task: message } : {}) },
          signal,
        );
      const create = opening
        ? () =>
            runWithScopedSessionAccess({
              cfg: opts?.config ?? getRuntimeConfig(),
              expectedSessionId: opening.parentSessionId,
              signal,
              targetSessionKey: opening.parentSessionKey,
              run: dispatch,
            })
        : dispatch;
      const result = opening
        ? await runSessionOpeningCreationOnce(
            {
              token: opts?.messageActionTurnCapability,
              agentId: caller?.agentId ?? opts?.requesterAgentIdOverride ?? "",
              runId: opts?.requesterTurnRunId,
              sessionKey: opts?.agentSessionKey ?? "",
              sessionId: opts?.expectedParentSessionId,
              messageId: opening.messageId,
            },
            create,
            (createdResult) => {
              const details = asOptionalRecord(createdResult.details);
              return details?.status !== "error" && details?.status !== "forbidden";
            },
          )
        : await create();
      const created = asOptionalRecord(result.details);
      if (created?.status !== "created") {
        return result;
      }
      return jsonResult({
        sessionKey: created.childSessionKey,
        sessionId: created.sessionId,
        runStarted: created.runStarted,
        ...(created.runId ? { runId: created.runId } : {}),
        ...(created.runError ? { runError: created.runError } : {}),
      });
    },
  };
}
