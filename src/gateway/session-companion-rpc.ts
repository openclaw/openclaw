import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
  validateSessionsCompanionAskParams,
  validateSessionsCompanionResetParams,
  validateSessionsCompanionStateParams,
} from "../../packages/gateway-protocol/src/index.js";
import { assertOperatorModelAllowed } from "../agents/admitted-run-context.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveAllowedModelRefCore } from "../agents/model-selection-resolve.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadExactSessionEntryFromStoreReadOnly } from "../config/sessions/session-accessor.js";
import {
  releaseSessionSourceAuthorities,
  type SessionSourceAssertion,
  type PreparedSessionSourceAuthority,
} from "../config/sessions/session-source-authority.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";
import {
  resolveOperatorRolePolicy,
  resolveGatewayOperatorRoleActor,
} from "./operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import type { GatewayRequestHandlers } from "./server-methods/types.js";
import { defineValidatedGatewayHandler } from "./server-methods/validation.js";
import { SessionCompanionAskError } from "./session-companion-errors.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import { captureSessionSharingMemoryFacts } from "./session-sharing-incognito.js";
import {
  hiddenSessionNotFound,
  type PreparedSessionMutationFacts,
  type SessionSharingTarget,
} from "./session-sharing-policy.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";
import {
  prepareProjectedSessionSharing,
  prepareSessionSharingProfiles,
  type PreparedSessionSharingProfiles,
} from "./session-sharing-read.js";
import { prepareSessionSharingSource } from "./session-sharing-source.js";
import { resolveRequestedSessionStoreTarget } from "./session-store-key.js";
import { resolveGatewayModelSupportsImages } from "./session-utils-model.js";
import { captureGatewayClientUploadCommitGuard } from "./upload-policy.js";

function resolveCompanionTarget(
  params: { sessionKey: string; agentId?: string | undefined },
  context: Parameters<GatewayRequestHandlers[string]>[0]["context"],
) {
  const companion = context.sessionCompanion;
  if (!companion) {
    return {
      ok: false as const,
      error: errorShape(ErrorCodes.UNAVAILABLE, "Side chat is unavailable."),
    };
  }
  const cfg = context.getRuntimeConfig();
  const requested = resolveRequestedSessionStoreTarget(cfg, params.sessionKey, params.agentId);
  if (!requested.ok) {
    return requested;
  }
  return {
    ok: true as const,
    companion,
    ...requested.value,
  };
}

function resolveSessionCompanionOwnerId(
  client: Parameters<GatewayRequestHandlers[string]>[0]["client"],
): string {
  const actor = resolveGatewayOperatorRoleActor(client);
  const profileId =
    client?.authenticatedUserProfile?.profileId ??
    (actor?.kind === "operator" ? actor.profileId : undefined);
  return profileId ? `profile:${profileId}` : "shared";
}

function companionTargetIsVisible(
  client: Parameters<GatewayRequestHandlers[string]>[0]["client"],
  context: Parameters<GatewayRequestHandlers[string]>[0]["context"],
  prepared: {
    target: SessionSharingTarget | null;
    membership: ReadonlySet<string>;
    profiles?: PreparedSessionSharingProfiles;
  },
): boolean {
  if (client?.connId && context.isConnectionActive?.(client.connId) === false) {
    return false;
  }
  const cfg = context.getRuntimeConfig();
  const sharingTarget = prepared.target;
  if (!sharingTarget) {
    return !(
      isNamedOperatorRoleEnforcementEnabled(cfg) ||
      resolveOperatorRolePolicy(client, cfg) !== undefined
    );
  }
  const sharing = prepareProjectedSessionSharing({
    client,
    cfg,
    profiles: prepared.profiles,
    isMember: (_target, id) => prepared.membership.has(id),
  });
  return sharing.canReadTarget(sharingTarget);
}

/**
 * Side chat runs read-only tools only for a client who could run the session's main chat itself.
 * Viewers and invited participants get conversation-only answers. Decided once, when the ask starts.
 */
function companionAllowsTools(
  client: Parameters<GatewayRequestHandlers[string]>[0]["client"],
  context: Parameters<GatewayRequestHandlers[string]>[0]["context"],
  prepared: {
    target: SessionSharingTarget | null;
    membership: ReadonlySet<string>;
    profiles?: PreparedSessionSharingProfiles;
  },
): boolean {
  if (!operatorScopeSatisfied("operator.write", client?.connect.scopes ?? [])) {
    return false;
  }
  if (!prepared.target) {
    return true;
  }
  const access = prepareProjectedSessionSharing({
    client,
    cfg: context.getRuntimeConfig(),
    profiles: prepared.profiles,
    isMember: (_target, id) => prepared.membership.has(id),
  }).accessForTarget(prepared.target);
  return access.canMutate && !access.invitedAccessCeiling;
}

export const sessionCompanionHandlers: GatewayRequestHandlers = {
  "sessions.companion.ask": defineValidatedGatewayHandler(
    "sessions.companion.ask",
    validateSessionsCompanionAskParams,
    async ({ params, respond, client, context, signal, hasCurrentClientAuthority }) => {
      const { sessionKey, agentId, question, selectionContext, attachments, model } = params;
      if (!question.trim()) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "question must contain non-whitespace text"),
        );
        return;
      }
      if (!client?.connId) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.FORBIDDEN, "Side chat questions require a connected client."),
        );
        return;
      }
      const target = resolveCompanionTarget({ sessionKey, agentId }, context);
      if (!target.ok) {
        respond(false, undefined, target.error);
        return;
      }
      const sourceCfg = context.getRuntimeConfig();
      let selectedModel: { provider: string; model: string } | undefined;
      if (model !== undefined) {
        const { model: raw, profile } = splitTrailingAuthProfile(model.trim());
        const fallback = resolveDefaultModelForAgent({ cfg: sourceCfg, agentId: target.agentId });
        const resolved = profile
          ? { error: "Side chat cannot pin a model account." }
          : resolveAllowedModelRefCore({
              cfg: sourceCfg,
              agentId: target.agentId,
              catalog: await context.loadGatewayModelCatalog({ agentId: target.agentId }),
              defaultProvider: fallback?.provider ?? DEFAULT_PROVIDER,
              defaultModel: fallback,
              raw,
            });
        if ("error" in resolved) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, resolved.error));
          return;
        }
        selectedModel = { provider: resolved.ref.provider, model: resolved.ref.model };
      }
      const sourceTargetScope = {
        agentId: target.agentId,
        sessionKey: target.sessionKey,
      };
      const companion = target.companion;
      const connId = client.connId;
      const assertLifetimeCurrent = () => {
        signal?.throwIfAborted();
        if (
          context.sessionCompanion !== companion ||
          client.connId !== connId ||
          client.invalidated ||
          hasCurrentClientAuthority?.() === false ||
          context.isConnectionActive?.(connId) === false
        ) {
          throw new SessionCompanionAskError("session-missing", "Side chat is unavailable.");
        }
      };
      const actorFacts = captureSessionSharingMemoryFacts(
        {
          ...sourceTargetScope,
          resolved: {
            storePath: resolveSessionStorePathCore(sourceCfg.session?.store, {
              agentId: target.agentId,
            }),
          },
        },
        assertLifetimeCurrent,
      );
      let releaseSharing: (() => void) | undefined;
      let capturedOperator:
        | Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>
        | undefined;
      let retainedSource: PreparedSessionSourceAuthority | undefined;
      try {
        const profiles = await prepareSessionSharingProfiles(client);
        let readSharingFacts: () => PreparedSessionMutationFacts;
        if (actorFacts) {
          readSharingFacts = actorFacts.readCurrent;
        } else {
          const preparedFacts = await prepareSessionMutationFacts({
            cfg: sourceCfg,
            ...sourceTargetScope,
            allowMissing: true,
          });
          releaseSharing = preparedFacts.release;
          readSharingFacts = () => preparedFacts.readCurrent(context.getRuntimeConfig());
        }
        const initialSharingFacts = readSharingFacts();
        const initialSharingTarget = initialSharingFacts.target;
        if (!companionTargetIsVisible(client, context, { ...initialSharingFacts, profiles })) {
          respond(false, undefined, hiddenSessionNotFound(target.sessionKey));
          return;
        }
        const readOnlyViewer = !companionAllowsTools(client, context, {
          ...initialSharingFacts,
          profiles,
        });
        const originalAttachments = attachments?.length ? structuredClone(attachments) : undefined;
        const assertInputCurrent = captureGatewayClientUploadCommitGuard({
          method: "sessions.companion.ask",
          requestParams: { attachments: originalAttachments },
          client,
          context,
        });
        const sourceTarget = initialSharingTarget ?? {
          agentId: target.agentId,
          canonicalKey: target.sessionKey,
          storeKey: target.sessionKey,
          storePath: resolveSessionStorePathCore(sourceCfg.session?.store, {
            agentId: target.agentId,
          }),
        };
        const sourceStore = sourceCfg.session?.store;
        const sourceMainKey = sourceCfg.session?.mainKey;
        const sourceScope = sourceCfg.session?.scope;
        const refuseSource = (): never => {
          throw new SessionCompanionAskError("session-missing", "Side chat is unavailable.");
        };
        const assertSourceCurrent: SessionSourceAssertion = Object.assign(
          () => {
            assertLifetimeCurrent();
            if (!companionTargetIsVisible(client, context, { ...readSharingFacts(), profiles })) {
              refuseSource();
            }
          },
          {
            async prepareSessionSource(): Promise<PreparedSessionSourceAuthority> {
              assertLifetimeCurrent();
              const read = await prepareSessionSharingSource(
                sourceTarget,
                assertLifetimeCurrent,
                actorFacts,
              );
              const assertCurrent = () => {
                assertSourceCurrent();
                read.assertCurrent();
                const cfg = context.getRuntimeConfig();
                if (
                  cfg.session?.store !== sourceStore ||
                  cfg.session?.mainKey !== sourceMainKey ||
                  cfg.session?.scope !== sourceScope
                ) {
                  refuseSource();
                }
              };
              try {
                assertCurrent();
              } catch (error) {
                await releaseSessionSourceAuthorities([read], [error]);
                throw error;
              }
              return {
                assertCurrent,
                checks: read.actorSource
                  ? []
                  : [
                      {
                        predicate: {
                          source: read.source,
                          sessionKey: sourceTarget.storeKey,
                          fields: ["sessionId", "createdActor", "visibility", "incognito"],
                          expected: read.target?.entry,
                        },
                        refuse: refuseSource,
                      },
                    ],
                release: read.release,
              };
            },
          },
        );
        assertInputCurrent?.();
        if (actorFacts) {
          retainedSource = await assertSourceCurrent.prepareSessionSource?.();
          retainedSource?.assertCurrent();
        }
        capturedOperator = await prepareGatewayOperatorRunAuthority({
          client,
          context,
          hasCurrentClientAuthority,
          invocationAuthority: { assertCurrent: assertSourceCurrent, signal },
        });
        assertSourceCurrent();
        assertInputCurrent?.();
        if (selectedModel && capturedOperator) {
          try {
            assertOperatorModelAllowed(capturedOperator.authority, selectedModel);
          } catch (error) {
            if (error instanceof SessionMutationAuthorizationChangedError) {
              throw error;
            }
            respond(
              false,
              undefined,
              errorShape(
                ErrorCodes.FORBIDDEN,
                error instanceof Error ? error.message : "Side chat cannot use this model.",
              ),
            );
            return;
          }
        }
        const result = await companion.ask({
          sessionKey: target.sessionKey,
          agentId: target.agentId,
          storePath: sourceTarget.storePath,
          // Sharing reads omit execution facts (runtime pin, harness, thinking, auth source).
          entry: (() => {
            const execution = loadExactSessionEntryFromStoreReadOnly({
              agentId: target.agentId,
              sessionKey: target.sessionKey,
              storePath: sourceTarget.storePath,
            })?.entry;
            return execution?.sessionId === initialSharingTarget?.entry?.sessionId
              ? execution
              : undefined;
          })(),
          question,
          ...(params.askId ? { askId: params.askId } : {}),
          ...(selectionContext ? { selectionContext } : {}),
          ...(originalAttachments ? { attachments: originalAttachments } : {}),
          ...(selectedModel ? { model: selectedModel } : {}),
          ownerId: resolveSessionCompanionOwnerId(client),
          connId,
          assertSourceCurrent,
          ...(assertInputCurrent ? { assertInputCurrent } : {}),
          ...(capturedOperator ? { operatorAuthority: capturedOperator.authority } : {}),
          readOnlyViewer,
          modelSupportsImages: (ref) =>
            resolveGatewayModelSupportsImages({
              loadGatewayModelCatalog: context.loadGatewayModelCatalog,
              loadGatewayModelCatalogSnapshot: context.loadGatewayModelCatalogSnapshot,
              agentId: target.agentId,
              provider: ref.provider,
              model: ref.model,
            }),
          ...(signal ? { signal } : {}),
        });
        retainedSource?.assertCurrent();
        assertSourceCurrent();
        respond(true, result);
      } catch (error) {
        if (error instanceof SessionMutationAuthorizationChangedError) {
          respond(false, undefined, error.error);
          return;
        }
        if (!(error instanceof SessionCompanionAskError)) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.UNAVAILABLE, "Side chat could not answer right now."),
          );
          return;
        }
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            error.message,
            error.reason === "busy"
              ? {
                  details: { code: GatewayErrorDetailCodes.SESSION_COMPANION_BUSY },
                  retryable: true,
                }
              : {
                  details: { reason: error.reason },
                  retryable:
                    error.reason === "rate-limited" ||
                    error.reason === "context-unavailable" ||
                    error.reason === "timeout" ||
                    error.reason === "stopped",
                  ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
                },
          ),
        );
      } finally {
        try {
          capturedOperator?.release();
          await retainedSource?.release?.();
        } finally {
          releaseSharing?.();
        }
      }
    },
  ),
  "sessions.companion.state": defineValidatedGatewayHandler(
    "sessions.companion.state",
    validateSessionsCompanionStateParams,
    async ({ params, respond, client, context }) => {
      const { sessionKey, agentId } = params;
      const target = resolveCompanionTarget({ sessionKey, agentId }, context);
      if (!target.ok) {
        respond(false, undefined, target.error);
        return;
      }
      const profiles = await prepareSessionSharingProfiles(client);
      const facts = await prepareSessionMutationFacts({
        cfg: context.getRuntimeConfig(),
        sessionKey: target.sessionKey,
        agentId: target.agentId,
        allowMissing: true,
      });
      try {
        const current = facts.readCurrent(context.getRuntimeConfig());
        if (
          !companionTargetIsVisible(client, context, {
            ...current,
            profiles,
          })
        ) {
          respond(false, undefined, hiddenSessionNotFound(target.sessionKey));
          return;
        }
        respond(
          true,
          target.companion.state({
            agentId: target.agentId,
            entry: current.target?.entry,
            sessionKey: target.sessionKey,
            ownerId: resolveSessionCompanionOwnerId(client),
          }),
        );
      } finally {
        facts.release();
      }
    },
  ),
  "sessions.companion.reset": defineValidatedGatewayHandler(
    "sessions.companion.reset",
    validateSessionsCompanionResetParams,
    ({ params, respond, client, context }) => {
      const { sessionKey, agentId } = params;
      const target = resolveCompanionTarget({ sessionKey, agentId }, context);
      if (!target.ok) {
        respond(false, undefined, target.error);
        return;
      }
      const reset = target.companion.reset({
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        ownerId: resolveSessionCompanionOwnerId(client),
        ...(params.cancelAskId ? { cancelAskId: params.cancelAskId } : {}),
      });
      if (params.cancelAskId && !reset) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "This side chat question is not running."),
        );
        return;
      }
      respond(true, { ok: true });
    },
  ),
};
