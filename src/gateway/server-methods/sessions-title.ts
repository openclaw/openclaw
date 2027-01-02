import {
  ErrorCodes,
  errorShape,
  validateSessionsTitlePrepareParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { monotonicNow } from "../../shared/monotonic-time.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../../utils/absolute-deadline.js";
import {
  prepareDashboardSessionTitle,
  sessionTitleModelDeadline,
} from "../dashboard-session-title.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { prepareSessionCreateModelSelection } from "../session-create-model-selection.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { rememberPreparedSessionTitle } from "../session-title-state.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import { resolveRegisteredCatalogCreateTarget } from "./session-catalog.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";
import { preparePersonalModelSelection } from "./users-model-account-access.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const sessionTitleHandlers: GatewayRequestHandlers = {
  "sessions.title.prepare": defineValidatedGatewayHandler(
    "sessions.title.prepare",
    validateSessionsTitlePrepareParams,
    async (options) => {
      const { params, respond, context, client, signal, hasCurrentClientAuthority } = options;
      const requestAuthority = readGatewayRequestMutationAuthority(options);
      const request = { ...params };
      const getCurrentConfig = context.getRuntimeConfig;
      const cfg = getCurrentConfig();
      const agent = resolveAgentIdOrRespondError({
        rawAgentId: request.agentId,
        respond,
        cfg,
      });
      if (!agent) {
        return;
      }
      const creationError = authorizeGatewaySessionCreation({
        cfg,
        client,
        agentId: agent.agentId,
      });
      if (creationError) {
        respond(false, undefined, creationError);
        return;
      }
      if (request.model && request.catalogId) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "sessions.title.prepare catalogId cannot include model",
          ),
        );
        return;
      }
      if (request.incognito || !request.message.trim()) {
        respond(true, { title: null });
        return;
      }
      const catalog = request.catalogId
        ? resolveRegisteredCatalogCreateTarget(request.catalogId, agent.agentId, cfg)
        : undefined;
      if (catalog && !catalog.ok) {
        respond(true, { title: null });
        return;
      }
      const deadline = sessionTitleModelDeadline(cfg);
      const expiry = new AbortController();
      const operationSignal = signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal;
      const prepare = async (): Promise<Parameters<RespondFn>> => {
        let capturedOperator: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
        try {
          const personalSelection = await preparePersonalModelSelection(
            { client, context, signal: operationSignal },
            request.model,
          );
          expiry.signal.throwIfAborted();
          const assertCallerCurrent = () => {
            expiry.signal.throwIfAborted();
            personalSelection?.assertCurrent();
            requestAuthority.assertCurrent();
            const currentCreationError = authorizeGatewaySessionCreation({
              cfg: getCurrentConfig(),
              client,
              agentId: agent.agentId,
            });
            if (currentCreationError) {
              throw new SessionMutationAuthorizationChangedError(currentCreationError);
            }
          };
          capturedOperator = await prepareGatewayOperatorRunAuthority({
            client,
            context,
            hasCurrentClientAuthority,
            invocationAuthority: { assertCurrent: assertCallerCurrent, signal: operationSignal },
          });
          assertCallerCurrent();
          const selection = prepareSessionCreateModelSelection({
            cfg,
            agentId: agent.agentId,
            input: catalog?.target ?? request.model,
            operatorAuthority: capturedOperator?.authority,
          });
          if (!selection.ok) {
            return [false, undefined, selection.error];
          }
          const entry = selection.selection;
          if (!entry) {
            return [true, { title: null }];
          }
          const assertCurrent = () => {
            assertCallerCurrent();
            const error = selection.validate?.();
            if (error) {
              throw new SessionMutationAuthorizationChangedError(error);
            }
          };
          const title = await prepareDashboardSessionTitle({
            cfg,
            agentId: agent.agentId,
            entry,
            userMessage: request.message,
            deadline,
            abortSignal: operationSignal,
            assertCurrent,
            operatorAuthority: capturedOperator?.authority,
          });
          assertCurrent();
          if (title && cfg.session?.refineTitles) {
            rememberPreparedSessionTitle({
              connId: client?.connId,
              agentId: agent.agentId,
              message: request.message,
              title,
            });
          }
          return [true, { title }];
        } catch (error) {
          const failure =
            error instanceof ModelAccountConnectAuthorityError
              ? errorShape(ErrorCodes.FORBIDDEN, error.message)
              : error instanceof SessionMutationAuthorizationChangedError
                ? error.error
                : undefined;
          if (!failure) {
            throw error;
          }
          return [false, undefined, failure];
        } finally {
          capturedOperator?.release();
        }
      };
      const result = await awaitWithinDeadline(prepare, deadline, monotonicNow);
      if (result === ABSOLUTE_DEADLINE_EXPIRED) {
        expiry.abort();
        respond(true, { title: null });
        return;
      }
      respond(...result);
    },
  ),
};
