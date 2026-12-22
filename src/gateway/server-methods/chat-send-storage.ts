import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { acquireSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import { runWithSessionActorStorage } from "../../config/sessions/session-actor-storage-binding.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  resolveChatSendSessionKey,
  resolveRequestedSessionAgentId,
} from "../session-request-agent.js";
import { sessionTitleRequests } from "../session-title-state.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function runChatSendWithStorage(
  handlerOptions: GatewayRequestHandlerOptions,
  run: (storage?: { release(): void; retain(sessionId: string): void }) => Promise<void>,
): Promise<void> {
  const rawKey = handlerOptions.params.sessionKey;
  if (typeof rawKey !== "string" || !isIncognitoSessionKey(rawKey)) {
    return run();
  }
  const cfg = handlerOptions.context.getRuntimeConfig();
  const requested = resolveRequestedSessionAgentId(
    cfg,
    rawKey,
    typeof handlerOptions.params.agentId === "string" ? handlerOptions.params.agentId : undefined,
  );
  if (!requested.ok) {
    handlerOptions.respond(false, undefined, requested.error);
    return;
  }
  let active = true;
  let retainedSessionId: string | undefined;
  const assertCurrent = () => {
    if (!active) {
      throw new Error("Chat session storage admission ended");
    }
  };
  const binding = await acquireSessionActorStorage(
    {
      sessionKey: resolveChatSendSessionKey(cfg, rawKey, requested.agentId),
      agentId: requested.agentId,
    },
    {
      lifetime: { assertCurrent, assertReadable: assertCurrent },
      authority: { assertCurrent, authorize: assertCurrent },
    },
  );
  if (!binding) {
    respondError(
      handlerOptions.respond,
      ErrorCodes.INVALID_REQUEST,
      `Incognito session "${resolveChatSendSessionKey(cfg, rawKey, requested.agentId)}" was not found.`,
    );
    return;
  }
  const close = () => {
    if (!active) {
      return;
    }
    active = false;
    void binding.actor.release().catch((error: unknown) => {
      handlerOptions.context.logGateway.warn(
        `Chat session storage cleanup failed: ${String(error)}`,
      );
    });
  };
  const release = () => {
    const title =
      retainedSessionId &&
      sessionTitleRequests.get({
        sessionId: retainedSessionId,
        sessionKey: binding.actor.target.sessionKey,
        storePath: binding.path,
      });
    if (title) {
      void title.then(close, close);
    } else {
      close();
    }
  };
  try {
    await runWithSessionActorStorage(binding, () =>
      run({
        release,
        retain(sessionId) {
          retainedSessionId = sessionId;
        },
      }),
    );
  } finally {
    if (!retainedSessionId) {
      release();
    }
  }
}
