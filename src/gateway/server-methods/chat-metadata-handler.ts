import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateChatMetadataParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ChatMetadataParams } from "../../../packages/gateway-protocol/src/index.js";
import { gatewayStartupUnavailableDetails } from "../../../packages/gateway-protocol/src/startup-unavailable.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  isPreparedModelRuntimeMissingOwnerError,
  PreparedModelRuntimePublicationSupersededError,
} from "../../agents/prepared-model-runtime.errors.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { UserModelAccountSelection } from "../model-account-authority.js";
import { ModelAccountConnectAuthorityError } from "../model-account-connect-errors.js";
import { prepareOperatorModelPresentation } from "../operator-model-presentation.js";
import { operatorSessionCap } from "../operator-role-policy.js";
import { SESSION_READ_SCOPE } from "../operator-scopes.js";
import { projectModelFastModeCatalog } from "../session-fast-mode-presentation.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { hiddenSessionNotFound } from "../session-sharing-policy.js";
import { prepareSessionSharingRead } from "../session-sharing-target-read.js";
import { createSessionListEntryFilter } from "../session-sharing.js";
import { readWorkerPlacementIdentity } from "../worker-environments/placement-projector.js";
import { readSessionWorkerPlacementAsync } from "../worker-environments/session-placement-lifecycle.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import { ChatMetadataStartingError } from "./chat-metadata-facts.js";
import { prepareChatMetadataSessionRead } from "./chat-metadata-session-read.js";
import { prepareChatComposerMetadata } from "./models-list-session.js";
import { createPreparedReadHandler } from "./prepared-read.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { preparePersonalModelAccountSelection } from "./users-model-account-access.js";
import { prepareAuthenticatedProfile } from "./users-profile-access.js";
import { assertValidParams } from "./validation.js";

export async function resolveChatMetadataReadParams(
  options: GatewayRequestHandlerOptions,
  params: ChatMetadataParams,
  draftAccountSelection?: UserModelAccountSelection,
): Promise<ChatMetadataReadParams | undefined> {
  const { respond, context, client, signal } = options;
  const cfg = context.getRuntimeConfig();
  draftAccountSelection?.assertCurrent();
  const requester = await prepareAuthenticatedProfile(options);
  const isRequestCurrent = () => !signal?.aborted;
  const assertRequestCurrent = () => {
    if (!isRequestCurrent()) {
      throw new PreparedModelRuntimePublicationSupersededError(
        "Chat metadata request ended. Start a new request to retry.",
      );
    }
    draftAccountSelection?.assertCurrent();
  };
  if (params.sessionKey) {
    const sessionKey = params.sessionKey;
    const requested = resolveRequestedSessionAgentId(
      cfg,
      params.sessionKey,
      normalizeOptionalString(params.agentId),
      "read",
    );
    if (!requested.ok) {
      respond(false, undefined, requested.error);
      return undefined;
    }
    const requesterProfileId = requester.profileId;
    const read = await prepareChatMetadataSessionRead({
      cfg,
      sessionKey,
      agentId: requested.agentId,
      assertRequestCurrent,
    });
    const session = read.selected;
    let sharing: Awaited<ReturnType<typeof prepareSessionSharingRead>> | undefined;
    const release = () => {
      sharing?.release();
      read.release();
    };
    const isCurrent = () => isRequestCurrent() && read.isCurrent();
    const assertVisible = () => {
      const currentConfig = (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)();
      const visible = createSessionListEntryFilter({
        client,
        cfg: currentConfig,
        membership: sharing?.readCurrent(currentConfig).membership,
      });
      if (
        session.entry &&
        visible?.(session.legacyKey ?? session.canonicalKey, session.entry) === false
      ) {
        throw new SessionMutationAuthorizationChangedError(hiddenSessionNotFound(sessionKey));
      }
    };
    try {
      if (operatorSessionCap(client, cfg) === "invited") {
        sharing = await prepareSessionSharingRead({ cfg, sessionKey, agentId: requested.agentId });
      }
      assertVisible();
      const sessionId = session.entry?.sessionId;
      const placement =
        params.includeModels === false
          ? undefined
          : await readSessionWorkerPlacementAsync({ context, sessionId });
      const workerInference = placement
        ? readWorkerPlacementIdentity(placement, context.workerEnvironmentService)?.inference
        : undefined;
      const turnModel =
        params.includeModels === false || !session.entry
          ? undefined
          : await read.resolveTurnModel();
      assertVisible();
      assertRequestCurrent();
      read.assertCurrent();
      return {
        agentId: resolveSessionAgentId({
          sessionKey: params.sessionKey,
          config: session.cfg,
          agentId: requested.agentId,
        }),
        sessionKey: session.canonicalKey,
        storePath: session.readSource?.path ?? session.storePath,
        sessionEntry: session.entry,
        turnModel,
        ...(workerInference ? { workerInference } : {}),
        isCurrent,
        assertCurrent: () => {
          assertVisible();
          assertRequestCurrent();
          read.assertCurrent();
        },
        withCurrent: (consume) =>
          read.withCurrent(() => {
            assertVisible();
            return consume();
          }),
        beforeRequest: () => {
          assertVisible();
          assertRequestCurrent();
          read.beforeRequest();
        },
        release,
        requesterProfileId,
      };
    } catch (error) {
      release();
      throw error;
    }
  }
  const resolved = resolveAgentIdOrRespondError({
    rawAgentId: params.agentId?.trim() ? normalizeAgentId(params.agentId) : undefined,
    respond,
    cfg,
  });
  if (!resolved) {
    return undefined;
  }
  assertRequestCurrent();
  return {
    agentId: resolved.agentId,
    requesterProfileId: draftAccountSelection?.owner ?? requester.profileId,
    isCurrent: isRequestCurrent,
    assertCurrent: assertRequestCurrent,
    ...(draftAccountSelection ? { draftAccountSelection } : {}),
  };
}

export const handleChatMetadataRequest = createPreparedReadHandler(
  async (options) => {
    const { params, respond: respondToCaller, context, client } = options;
    if (!assertValidParams(params, validateChatMetadataParams, "chat.metadata", respondToCaller)) {
      return undefined;
    }
    let scope: ChatMetadataReadParams | undefined;
    try {
      const draftAccountSelection =
        !params.sessionKey && params.authProfileId
          ? await preparePersonalModelAccountSelection(
              options,
              params.authProfileId,
              SESSION_READ_SCOPE,
            )
          : undefined;
      scope = await resolveChatMetadataReadParams(options, params, draftAccountSelection);
      if (!scope) {
        return undefined;
      }
      if (params.includeModels === false) {
        scope.includeModels = false;
        scope.ifRevision = params.ifRevision;
      }
      const readScope = scope;
      const assertCurrent = () => {
        readScope.draftAccountSelection?.assertCurrent();
        readScope.assertCurrent?.();
      };
      assertCurrent();
      return {
        assertCurrent,
        release: readScope.release,
        run: async (respond) => {
          const result =
            params.mode === "composer"
              ? { composer: await prepareChatComposerMetadata(options, readScope, assertCurrent) }
              : { metadata: await context.readChatMetadata(readScope) };
          const publish = () => {
            assertCurrent();
            const cfg = context.getRuntimeConfig();
            if (result.composer) {
              respond(true, result.composer(cfg));
              return;
            }
            const { metadata } = result;
            const policy =
              metadata.models &&
              prepareOperatorModelPresentation({
                cfg,
                policyConfig: context.getCommittedRuntimeConfig?.() ?? cfg,
                client,
              })?.forAgent(readScope.agentId, metadata.models);
            respond(
              true,
              projectModelFastModeCatalog(policy ? policy.metadata(metadata) : metadata, client),
            );
          };
          if (readScope.withCurrent) {
            await readScope.withCurrent(publish);
          } else {
            publish();
          }
        },
      };
    } catch (error) {
      scope?.release?.();
      throw error;
    }
  },
  (error, { req, respond, params }) => {
    if (
      error instanceof ChatMetadataStartingError ||
      (params.mode === "composer" && isPreparedModelRuntimeMissingOwnerError(error))
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error.message, {
          retryable: true,
          retryAfterMs: 0,
          ...(error instanceof ChatMetadataStartingError
            ? { details: { ...gatewayStartupUnavailableDetails(), method: req.method } }
            : {}),
        }),
      );
      return;
    }
    if (error instanceof SessionMutationAuthorizationChangedError) {
      respond(false, undefined, error.error);
      return;
    }
    if (!(error instanceof ModelAccountConnectAuthorityError)) {
      throw error;
    }
    respond(false, undefined, errorShape(ErrorCodes.FORBIDDEN, error.message));
  },
);
