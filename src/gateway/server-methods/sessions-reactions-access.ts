import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  collectErrorGraphCandidates,
  formatErrorMessage,
  readErrorCauses,
} from "../../infra/errors.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { hasOperatorBoundary } from "../operator-role-policy.js";
import { resolveSessionHistoryUnavailableMessage } from "../session-history-error.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import type { SessionSharingTarget } from "../session-sharing-policy.js";
import { SessionMutationFactsUnavailableError } from "../session-sharing-preparation.js";
import { isSameSessionSharingTarget } from "../session-sharing-target-read.js";
import { prepareSessionSharingAccess } from "./sessions-sharing-authority.js";
import { requireVisibleSuggestionRole } from "./sessions-suggestions-access.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function deny(error: ErrorShape): never {
  throw new SessionMutationAuthorizationChangedError(error);
}

export async function withSessionReactionAccess(
  params: Pick<GatewayRequestHandlerOptions, "client" | "context" | "respond"> & {
    sessionKey: string;
    agentId?: string;
    write: boolean;
  },
  consume: (access: { target: SessionSharingTarget; assertCurrent: () => void }) => Promise<void>,
): Promise<void> {
  const { client, respond } = params;
  try {
    using access = await prepareSessionSharingAccess(params, () =>
      deny(errorShape(ErrorCodes.FORBIDDEN, "The reaction request ended. Retry the request.")),
    );
    if (!access) {
      return;
    }
    const readCurrent = (selected?: SessionSharingTarget) => {
      const { target, policyConfig, sharing } = access.readCurrent();
      if (selected && !isSameSessionSharingTarget(target, selected)) {
        throw new SessionMutationFactsUnavailableError();
      }
      if (
        !target ||
        (hasOperatorBoundary(client, policyConfig, sharing) && !sharing.canReadTarget(target))
      ) {
        deny(errorShape(ErrorCodes.INVALID_REQUEST, `unknown session: ${params.sessionKey}`));
      }
      requireVisibleSuggestionRole({
        cfg: policyConfig,
        client,
        sessionKey: params.sessionKey,
        target,
        sharing,
        respond: (_ok, _payload, error) => {
          if (error) {
            deny(error);
          }
        },
      });
      if (params.write) {
        const role = sharing.roleForTarget(target);
        const cap = sharing.sessionCap;
        if (cap === "none") {
          deny(
            errorShape(
              ErrorCodes.FORBIDDEN,
              "your operator role does not permit session reactions",
            ),
          );
        }
        if (cap === "view" && role === "viewer") {
          deny(
            errorShape(ErrorCodes.FORBIDDEN, "your operator role permits viewing sessions only"),
          );
        }
        if (!sharing.accessForTarget(target).canReact) {
          deny(
            sharing.authorizeTarget(target) ??
              errorShape(ErrorCodes.FORBIDDEN, "Your invitation does not permit reactions."),
          );
        }
      }
      return target;
    };
    const selected = readCurrent();
    await consume({
      target: selected,
      assertCurrent: () => {
        readCurrent(selected);
      },
    });
  } catch (error) {
    respond(
      false,
      undefined,
      error instanceof SessionMutationAuthorizationChangedError
        ? error.error
        : reactionError(error, params.write),
    );
  }
}

function reactionError(error: unknown, write: boolean): ErrorShape {
  if (!write) {
    const causes =
      error instanceof SessionMutationFactsUnavailableError
        ? collectErrorGraphCandidates(error.cause, readErrorCauses)
        : [error];
    const timeout = causes.find(
      (cause) => cause instanceof WorkerTaskError && cause.code === "timeout",
    );
    const message = resolveSessionHistoryUnavailableMessage(timeout);
    if (message) {
      return errorShape(ErrorCodes.UNAVAILABLE, message, {
        details: { method: "session.reactions.list" },
        retryable: true,
        retryAfterMs: 250,
      });
    }
  }
  return errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error));
}
