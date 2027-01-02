import {
  ErrorCodes,
  errorShape,
  validateEnvironmentsSessionCreateParams,
  validateEnvironmentsSessionDestroyParams,
  validateEnvironmentsSessionStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayPersonalToolParticipant,
} from "../../agents/tools/gateway-caller-context.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { chatRef, type ChatRef } from "../../sessions/chat-ref.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { prepareSessionMutationFacts } from "../session-sharing-preparation.js";
import {
  prepareProjectedSessionSharing,
  prepareSessionSharingProfiles,
} from "../session-sharing-read.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "../session-utils-store.js";
import { summarizeWorkerEnvironment } from "../worker-environments/environment-summary.js";
import type { WorkerEnvironmentSessionIdentity } from "../worker-environments/session-attachment.js";
import { formatForLog } from "../ws-log.js";
import { captureSessionEnvironmentToolPolicy } from "./environments.session-tool-policy.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { dispatchUiCommandToRequester } from "./ui-command.js";
import { defineValidatedGatewayMethod } from "./validation.js";

export function canObserveSandboxBrowser(client: GatewayRequestHandlerOptions["client"]): boolean {
  return (
    client !== null &&
    !client.internal?.syntheticClient &&
    !client.internal?.agentToolCaller &&
    !client.internal?.agentRuntimeIdentity &&
    hasGatewayAdminScope(client)
  );
}

export function warnSandboxBrowserLookupFailed(
  context: Pick<GatewayRequestHandlerOptions["context"], "logGateway">,
  error: unknown,
) {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  context.logGateway.warn(`sandbox browser lookup failed: ${formatForLog(cause)}`);
}

export function readSessionEnvironmentToolCaller(client: GatewayRequestHandlerOptions["client"]) {
  const ambient = client?.internal?.syntheticClient ? getGatewayToolCallerIdentity() : undefined;
  return (
    client?.internal?.agentToolCaller ??
    client?.internal?.agentRuntimeIdentity ??
    (ambient?.operationalRunInstance ? ambient : undefined)
  );
}

export async function resolveSessionEnvironmentCaller(
  options: GatewayRequestHandlerOptions,
  requested: { sessionKey?: string; agentId?: string } = {},
): Promise<{
  identity: WorkerEnvironmentSessionIdentity;
  chat: ChatRef;
  databaseIdentity: string;
  loadEntry: () => Promise<InternalSessionEntry>;
  assertCurrent: () => void;
  signal?: AbortSignal;
  release: () => void;
}> {
  const { context, client } = options;
  const tool = client?.internal?.agentToolCaller;
  const ambient = client?.internal?.syntheticClient ? getGatewayToolCallerIdentity() : undefined;
  const owner = readSessionEnvironmentToolCaller(client);
  if (!client || (client.internal?.syntheticClient && !owner)) {
    throw new Error(
      "Conversation environments require an authenticated operator or admitted agent run",
    );
  }
  if (tool && !tool.assertCurrent) {
    throw new Error("Conversation environment tool has no live run authority");
  }
  if (
    owner &&
    ((requested.sessionKey && requested.sessionKey !== owner.sessionKey) ||
      (requested.agentId && requested.agentId !== owner.agentId))
  ) {
    throw new Error("An agent can only manage its own conversation environment");
  }
  const sessionKey = owner?.sessionKey ?? requested.sessionKey;
  if (!sessionKey) {
    throw new Error("sessionKey is required for operator environment requests");
  }
  const selected = resolveRequestedSessionAgentId(
    context.getRuntimeConfig(),
    sessionKey,
    owner?.agentId ?? requested.agentId,
  );
  if (!selected.ok) {
    throw new Error(selected.error.message);
  }
  if (
    isIncognitoSessionKey(
      resolveSessionStoreIdentity({
        cfg: context.getRuntimeConfig(),
        sessionKey,
        agentId: selected.agentId,
      }).canonicalKey,
    )
  ) {
    throw new Error("A persistent conversation is required for an attached environment");
  }
  const profiles = await prepareSessionSharingProfiles(client);
  const read = await prepareSessionMutationFacts({
    cfg: context.getRuntimeConfig(),
    sessionKey,
    agentId: selected.agentId,
  });
  try {
    const target = read.readCurrent(context.getRuntimeConfig()).target;
    if (!target?.readSource || target.entry.incognito === true) {
      throw new Error("A persistent conversation is required for an attached environment");
    }
    const readSource = target.readSource;
    const chat = chatRef({
      agentId: selected.agentId,
      storePath: readSource.path,
      sessionKey: target.storeKey,
    });
    const identity = {
      sessionId: target.entry.sessionId,
      sessionKey: target.canonicalKey,
      agentId: selected.agentId,
      ...(target.entry.lifecycleRevision
        ? { sessionLifecycleRevision: target.entry.lifecycleRevision }
        : {}),
    };
    const signals = [
      options.signal,
      client.connectionSignal,
      ...(ambient?.approvalSignals ?? []),
    ].filter((signal): signal is AbortSignal => signal !== undefined);
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      options.sessionMutationCommitGuard?.();
      options.sessionMutationAuthorization?.assertCurrent();
      if (client.invalidated || options.hasCurrentClientAuthority?.() === false) {
        throw new Error("Conversation environment access expired. Reconnect and retry.");
      }
      tool?.assertCurrent?.();
      if (
        ambient &&
        (!ambient.operationalRunInstance ||
          (ambient.gatewayContextResolver && ambient.gatewayContextResolver() !== context))
      ) {
        throw new Error("Conversation environment tool belongs to a different or retired Gateway");
      }
      const cfg = context.getRuntimeConfig();
      const facts = read.readCurrent(cfg);
      if (
        facts.target?.entry.sessionId !== identity.sessionId ||
        facts.target.entry.lifecycleRevision !== identity.sessionLifecycleRevision
      ) {
        throw new Error("Conversation identity changed before the environment operation");
      }
      if (!owner) {
        const sharing = prepareProjectedSessionSharing({
          cfg,
          client,
          profiles,
          isMember: (_target, id) => facts.membership.has(id),
        });
        const denied = facts.target && sharing.authorizeTarget(facts.target);
        if (denied) {
          throw new Error(denied.message);
        }
      }
    };
    assertCurrent();
    return {
      identity,
      chat,
      databaseIdentity: readSource.databaseIdentity,
      async loadEntry() {
        const { entry, canonicalKey, legacyKey, capturedReadSource } =
          await loadGatewaySessionEntryReadOnlyAsync(
            sessionKey,
            { agentId: chat.agentId },
            context.getRuntimeConfig(),
          );
        assertCurrent();
        if (
          !entry ||
          (legacyKey ?? canonicalKey) !== chat.sessionKey ||
          capturedReadSource?.databaseIdentity !== readSource.databaseIdentity ||
          capturedReadSource.databaseBirthtime !== readSource.databaseBirthtime ||
          capturedReadSource.path !== chat.storePath
        ) {
          throw new Error(
            "Cannot read the sandbox browser's conversation. Reopen Desktop to retry.",
          );
        }
        return entry;
      },
      assertCurrent,
      signal,
      release: read.release,
    };
  } catch (error) {
    read.release();
    throw error;
  }
}

function failure(error: unknown) {
  return errorShape(
    ErrorCodes.INVALID_REQUEST,
    error instanceof Error ? error.message : "Conversation environment request failed",
  );
}

export const environmentsSessionHandlers: GatewayRequestHandlers = {
  "environments.session.create": defineValidatedGatewayMethod(
    "environments.session.create",
    validateEnvironmentsSessionCreateParams,
    async (options) => {
      const { params, respond, context } = options;
      const caller = await resolveSessionEnvironmentCaller(options, params);
      try {
        const { presentation, ...request } = params;
        if (presentation) {
          try {
            resolveGatewayPersonalToolParticipant(options.client?.internal?.agentRuntimeIdentity);
          } catch (error) {
            throw new Error(
              `${error instanceof Error ? error.message : String(error)} Create the environment without presentation, then show it with screen (desktop_show or portal_show with environmentId) and user set to the requester's requester_profile.id.`,
              { cause: error },
            );
          }
        }
        const assertAllowed = presentation
          ? captureSessionEnvironmentToolPolicy(options, caller, "screen").assertAllowed
          : caller.assertCurrent;
        assertAllowed();
        const service = context.workerEnvironmentService;
        if (!service) {
          throw new Error("Cloud worker environments are not configured");
        }
        const result = await service.createSessionAttachment(
          { ...request, ...caller.identity },
          assertAllowed,
          caller.signal,
          presentation
            ? async ({ environmentId }) => {
                assertAllowed();
                const dispatched = dispatchUiCommandToRequester({
                  client: options.client,
                  context,
                  params: {
                    sessionKey: caller.identity.sessionKey,
                    agentId: caller.identity.agentId,
                    command: {
                      kind: "panel",
                      panel: presentation === "desktop" ? "desktop" : "portal",
                      environmentId,
                      open: true,
                      dock: "right",
                    },
                  },
                });
                if (!dispatched.ok) {
                  throw new Error(dispatched.error.message);
                }
                assertAllowed();
              }
            : undefined,
        );
        assertAllowed();
        respond(true, { ...result, environment: summarizeWorkerEnvironment(result.environment) });
      } finally {
        caller.release();
      }
    },
    failure,
  ),
  "environments.session.status": defineValidatedGatewayMethod(
    "environments.session.status",
    validateEnvironmentsSessionStatusParams,
    async (options) => {
      const { params, respond, context } = options;
      const caller = await resolveSessionEnvironmentCaller(options, params);
      try {
        const readAttachment = () => {
          const status = context.workerEnvironmentService?.getSessionAttachmentStatus(
            caller.identity.sessionId,
          );
          if (params.environmentId && status?.attachment.environmentId !== params.environmentId) {
            throw new Error("Conversation environment target changed");
          }
          return status;
        };
        let result = readAttachment();
        let sandboxBrowser;
        if (
          params.includeSandboxBrowser &&
          canObserveSandboxBrowser(options.client) &&
          result?.attachment.closedAtMs !== null
        ) {
          try {
            const {
              SandboxBrowserLookupError,
              resolveSandboxDesktopTarget,
              sandboxDesktopEnvironment,
            } = await import("../desktop/sandbox-source.js");
            let unavailableReason: string | undefined;
            const offered = await resolveSandboxDesktopTarget({
              getConfig: context.getRuntimeConfig,
              ...caller.identity,
              loadEntry: caller.loadEntry,
              placementService: context.workerSessionPlacementService,
              assertCurrent: caller.assertCurrent,
            }).then(
              (target) => !("refusal" in target),
              (error: unknown) => {
                if (error instanceof SandboxBrowserLookupError) {
                  if (error.cause) {
                    warnSandboxBrowserLookupFailed(context, error);
                  }
                  unavailableReason = error.checkFailed ? error.message : undefined;
                  return error.offersBrowser;
                }
                throw error;
              },
            );
            if (offered) {
              sandboxBrowser = {
                sessionId: caller.identity.sessionId,
                environment: sandboxDesktopEnvironment(caller.identity),
                ...(unavailableReason ? { unavailableReason } : {}),
              };
            }
          } catch (error) {
            warnSandboxBrowserLookupFailed(context, error);
          }
          result = readAttachment();
          if (result?.attachment.closedAtMs === null) {
            sandboxBrowser = undefined;
          }
        }
        caller.assertCurrent();
        respond(true, {
          ...(result
            ? {
                attachment: result.attachment,
                closed: result.attachment.closedAtMs !== null,
                environment: summarizeWorkerEnvironment(result.environment),
              }
            : { attachment: null }),
          ...(sandboxBrowser ? { sandboxBrowser } : {}),
        });
      } finally {
        caller.release();
      }
    },
    failure,
  ),
  "environments.session.destroy": defineValidatedGatewayMethod(
    "environments.session.destroy",
    validateEnvironmentsSessionDestroyParams,
    async (options) => {
      const { params, respond, context } = options;
      const caller = await resolveSessionEnvironmentCaller(options, params);
      try {
        const service = context.workerEnvironmentService;
        if (!service) {
          throw new Error("Cloud worker environments are not configured");
        }
        const result = await service.destroySessionAttachment(
          { sessionId: caller.identity.sessionId, environmentId: params.environmentId },
          caller.assertCurrent,
        );
        caller.assertCurrent();
        respond(true, {
          stopped: true,
          ...(result ? { environment: summarizeWorkerEnvironment(result) } : {}),
        });
      } finally {
        caller.release();
      }
    },
    failure,
  ),
};
