import { randomUUID } from "node:crypto";
import {
  GATEWAY_CLIENT_CAPS,
  isControlUiClient,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  type UiCommandParams,
  type UiCommandResult,
  type UiPresentation,
  validateUiCommandParams,
  validateUiCommandReportParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayPersonalToolParticipant,
} from "../../agents/tools/gateway-caller-context.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { resolveStoredSessionKeyForAgentStore } from "../session-store-key.js";
import { captureGatewayUiCommandTarget } from "../ui-command-target.js";
import type {
  GatewayClient,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
} from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

const PRESENTATION_TIMEOUT_MS = 8_000;
type PendingPresentation = {
  recipient: GatewayClient;
  panel: "browser" | "portal";
  portalId?: string;
  finish: (presentation: UiPresentation) => void;
};
// Only in-flight observations are retained; never reuse another browser’s result.
const presentations = new Map<string, PendingPresentation>();

function waitForPresentation(
  requestId: string,
  recipient: GatewayClient,
  panel: PendingPresentation["panel"],
  portalId?: string,
): Promise<UiPresentation> {
  return new Promise((resolve) => {
    const finish = (presentation: UiPresentation) => {
      clearTimeout(timer);
      recipient.connectionSignal?.removeEventListener("abort", disconnected);
      presentations.delete(requestId);
      resolve(presentation);
    };
    const unverified = (reason: "client-timeout" | "client-disconnected") =>
      finish({
        ...(panel === "browser" ? { panel } : portalId ? { portalId } : {}),
        status: "unverified",
        reason,
      });
    const disconnected = () => unverified("client-disconnected");
    const timer = setTimeout(() => unverified("client-timeout"), PRESENTATION_TIMEOUT_MS);
    presentations.set(requestId, { recipient, panel, portalId, finish });
    recipient.connectionSignal?.addEventListener("abort", disconnected, { once: true });
  });
}

export function dispatchUiCommandToRequester({
  params: commandParams,
  context,
  client,
  beforeDispatch,
}: Pick<GatewayRequestHandlerOptions, "context" | "client"> & {
  params: UiCommandParams;
  beforeDispatch?: (recipient: GatewayClient) => void;
}): { ok: true } | { ok: false; error: ReturnType<typeof errorShape> } {
  const runtimeIdentity = client?.internal?.agentRuntimeIdentity;
  const participant = resolveGatewayPersonalToolParticipant(runtimeIdentity);
  const commandSessionKey =
    "sessionKey" in commandParams.command
      ? commandParams.command.sessionKey
      : commandParams.sessionKey;
  const requestedSession = commandSessionKey
    ? resolveRequestedSessionAgentId(
        context.getRuntimeConfig(),
        commandSessionKey,
        commandParams.agentId,
      )
    : undefined;
  if (requestedSession && !requestedSession.ok) {
    return { ok: false, error: requestedSession.error };
  }
  const canonicalSessionKey =
    commandSessionKey && requestedSession?.ok
      ? resolveStoredSessionKeyForAgentStore({
          cfg: context.getRuntimeConfig(),
          agentId: requestedSession.agentId,
          sessionKey: commandSessionKey,
        })
      : undefined;
  const normalizedParams: UiCommandParams = {
    ...commandParams,
    ...(canonicalSessionKey ? { sessionKey: canonicalSessionKey } : {}),
    ...(requestedSession?.ok ? { agentId: requestedSession.agentId } : {}),
    command:
      canonicalSessionKey && "sessionKey" in commandParams.command
        ? { ...commandParams.command, sessionKey: canonicalSessionKey }
        : commandParams.command,
  };
  const requiredCommandCapability =
    normalizedParams.command.kind === "agent-github-settings"
      ? GATEWAY_CLIENT_CAPS.UI_AGENT_GITHUB_SETTINGS
      : undefined;
  const target = participant
    ? participant.gatewayUiCommandTarget
    : runtimeIdentity
      ? runtimeIdentity.gatewayUiCommandTarget
      : (getGatewayToolCallerIdentity()?.gatewayUiCommandTarget ??
        captureGatewayUiCommandTarget(client));
  // A session identifies what to open, never whose browser to move.
  let selectedRecipient: GatewayClient | undefined;
  const connIds =
    context.getClientConnIds?.((recipient) => {
      const selected =
        target !== undefined &&
        recipient.connId === target.connId &&
        !recipient.invalidated &&
        !recipient.connectionSignal?.aborted &&
        (!target.profileId || recipient.authenticatedUserProfile?.profileId === target.profileId) &&
        isControlUiClient(recipient.connect.client) &&
        hasGatewayClientCap(recipient.connect.caps, GATEWAY_CLIENT_CAPS.UI_COMMANDS) &&
        (!requiredCommandCapability ||
          hasGatewayClientCap(recipient.connect.caps, requiredCommandCapability));
      if (selected) {
        selectedRecipient = recipient;
      }
      return selected;
    }) ?? new Set<string>();
  if (connIds.size === 0) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.UNAVAILABLE,
        target
          ? "requesting Control UI is no longer connected; ask again from the open Control UI"
          : "no requesting Control UI; ask from the Control UI to change its view",
      ),
    };
  }

  participant?.assertCurrent();
  if (selectedRecipient) {
    beforeDispatch?.(selectedRecipient);
  }
  context.broadcastToConnIds("ui.command", normalizedParams, connIds);
  return { ok: true };
}

export const uiCommandHandlers: GatewayRequestHandlers = {
  "ui.command.result": defineValidatedGatewayMethod(
    "ui.command.result",
    validateUiCommandReportParams,
    ({ params, client, respond }) => {
      const pending = presentations.get(params.requestId);
      if (
        !pending ||
        !client ||
        !isControlUiClient(client.connect.client) ||
        client.connId !== pending.recipient.connId ||
        pending.recipient.invalidated ||
        pending.recipient.connectionSignal?.aborted ||
        client.invalidated ||
        client.connectionSignal?.aborted ||
        pending.panel !== ("panel" in params.presentation ? params.presentation.panel : "portal") ||
        (pending.portalId &&
          (!("portalId" in params.presentation) ||
            params.presentation.portalId !== pending.portalId))
      ) {
        respond(true, { ok: false });
        return;
      }
      pending.finish(params.presentation);
      respond(true, { ok: true });
    },
  ),
  "ui.command": defineValidatedGatewayMethod(
    "ui.command",
    validateUiCommandParams,
    async (options) => {
      const command = options.params.command;
      const observedPanel =
        command.kind === "panel" &&
        command.open &&
        (command.panel === "portal" || command.panel === "browser")
          ? command.panel
          : undefined;
      const requestId = observedPanel ? randomUUID() : undefined;
      let observation: Promise<UiPresentation> | undefined;
      const result = dispatchUiCommandToRequester({
        ...options,
        // Correlation is assigned here, never accepted from a caller.
        params: {
          command,
          ...(options.params.sessionKey ? { sessionKey: options.params.sessionKey } : {}),
          ...(options.params.agentId ? { agentId: options.params.agentId } : {}),
          ...(requestId ? { requestId } : {}),
        },
        beforeDispatch:
          requestId && observedPanel
            ? (recipient) => {
                observation = waitForPresentation(
                  requestId,
                  recipient,
                  observedPanel,
                  "portalId" in command ? command.portalId : undefined,
                );
              }
            : undefined,
      });
      if (result.ok) {
        const presentation = observation ? await observation : undefined;
        resolveGatewayPersonalToolParticipant(
          options.client?.internal?.agentRuntimeIdentity,
        )?.assertCurrent();
        // Presentation feedback is additive; unrelated UI commands retain their response contract.
        const reply: UiCommandResult = {
          ok: true,
          ...(presentation ? { delivery: "dispatched", presentation } : {}),
        };
        options.respond(true, reply);
      } else {
        options.respond(false, undefined, result.error);
      }
    },
    (error) =>
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        error instanceof Error ? error.message : String(error),
      ),
  ),
};
