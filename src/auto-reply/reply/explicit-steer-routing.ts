import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  resolveExplicitSessionStorePathForScope,
  resolveSessionStorePathCore,
} from "../../config/sessions/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  getSessionControllerOperation,
  captureReplyMessageInjectionTarget,
} from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import {
  isAuthorizedTextSlashCommandTurn,
  isNativeCommandTurn,
  type CommandTurnContext,
} from "../command-turn-context.js";
import { resolveDetectedCommandTurnContext } from "../command-turn-detection.js";
import type { MsgContext } from "../templating.js";
import { resolveCommandSourceSessionKey } from "./command-source-session-key.js";

export function parseSteerMessage(raw: string): string | null {
  const match = raw.trim().match(/^\/(?:steer|tell)(?:\s+([\s\S]*))?$/i);
  return match ? (match[1] ?? "").trim() : null;
}

function listSteerCandidateSessionKeys(targetSessionKey: string): string[] {
  return targetSessionKey.includes(":slash:")
    ? [
        targetSessionKey,
        targetSessionKey.replace(":slash:", ":direct:"),
        targetSessionKey.replace(":slash:", ":dm:"),
      ]
    : [targetSessionKey];
}

function readExplicitSteerMessage(
  commandTurn: CommandTurnContext,
  commandBody = commandTurn.body,
): string | null {
  if (!isNativeCommandTurn(commandTurn) && !isAuthorizedTextSlashCommandTurn(commandTurn)) {
    return null;
  }
  return parseSteerMessage(commandBody ?? "");
}

export function isExplicitSteerCommandTurn(commandTurn: CommandTurnContext): boolean {
  return readExplicitSteerMessage(commandTurn) !== null;
}

export function resolveActiveExplicitSteerSessionKey(params: {
  cfg: OpenClawConfig;
  ctx: MsgContext;
  sessionKey?: string;
  commandBody?: string;
}): string | undefined {
  const message = readExplicitSteerMessage(
    resolveDetectedCommandTurnContext(params.ctx, params.cfg),
    params.commandBody,
  );
  if (!message) {
    return undefined;
  }

  const sourceSessionKey = resolveCommandSourceSessionKey({
    ...params,
    sessionKey: params.sessionKey ?? params.ctx.SessionKey,
  });
  if (!sourceSessionKey) {
    return undefined;
  }
  const agentId = resolveSessionAgentId({
    sessionKey: sourceSessionKey,
    config: params.cfg,
    fallbackAgentId: params.ctx.AgentId,
  });
  const storePath =
    resolveExplicitSessionStorePathForScope({ agentId, sessionKey: sourceSessionKey }) ??
    resolveSessionStorePathCore(params.cfg.session?.store, { agentId });
  for (const candidateKey of listSteerCandidateSessionKeys(sourceSessionKey)) {
    const operation = getSessionControllerOperation(
      candidateKey,
      captureSessionTarget({ storeScope: storePath, sessionKey: candidateKey, agentId }),
    );
    if (captureReplyMessageInjectionTarget(operation)) {
      return candidateKey;
    }
  }
  return undefined;
}
