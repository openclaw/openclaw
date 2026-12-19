import { statSync } from "node:fs";
import path from "node:path";
import {
  ErrorCodes,
  validateSessionsCatalogArchiveParams,
  validateSessionsCatalogContinueParams,
  validateSessionsCatalogImportParams,
  validateSessionsCatalogReadParams,
  validateSessionsCatalogRouteParams,
  validateSessionsCatalogStartTerminalParams,
  type SessionCatalogLocator,
} from "../../../packages/gateway-protocol/src/index.js";
import { allowsProcessHomeSessionScan } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  SessionCatalogCreateTarget,
  SessionCatalogProvider,
} from "../../plugins/session-catalog.js";
import { bindPluginSessionConversation } from "../../plugins/session-conversation-binding.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { recordSessionStateEventAsync } from "../../sessions/session-state-events.js";
import { upsertSessionUpstreamLinkAsync } from "../../sessions/session-upstream-links.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import { respondError } from "./response.js";
import {
  copySessionCatalogToGateway,
  resolveSessionCatalogGatewayConversation,
} from "./session-catalog-gateway-copy.js";
import { importAuthorizedSessionCatalog } from "./session-catalog-import.js";
import { retireSessionCatalogLists } from "./session-catalog-list-operations.js";
import { listSessionCatalogHandler } from "./session-catalog-list.js";
import {
  allowProcessHomeFallback,
  catalogRegistrationSnapshot,
  createSessionCatalogRequestNodeSnapshot,
  listSessionCatalogProvider,
  resolveProviderCreateTarget,
} from "./session-catalog-provider-access.js";
import { readAuthorizedSessionCatalog } from "./session-catalog-read.js";
import { catalogError, respondMissingSessionCatalog } from "./session-catalog-result.js";
import {
  isSessionCatalogShareRoutePublished,
  resolveSessionCatalogRoute,
} from "./session-catalog-route.js";
import {
  isSessionCatalogThreadVisibilityCurrent,
  resolveSessionCatalogThreadVisibility,
} from "./session-catalog-visibility.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  RespondFn,
} from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export function resolveSessionCatalogProvider(
  catalogId: string,
): SessionCatalogProvider | undefined {
  return catalogRegistrationSnapshot().providers.find((candidate) => candidate.id === catalogId);
}

type SessionCatalogCreateTargetResolution =
  | { ok: true; target: SessionCatalogCreateTarget & { pluginOwnerId: string } }
  | { ok: false; message: string; unknownCatalog?: true };

export function resolveRegisteredCatalogCreateTarget(
  catalogId: string,
  agentId: string,
  config: OpenClawConfig,
): SessionCatalogCreateTargetResolution {
  const registration = catalogRegistrationSnapshot().registrations.find(
    (entry) => entry.provider.id === catalogId,
  );
  if (!registration) {
    return {
      ok: false,
      message: `unknown session catalog: ${catalogId}`,
      unknownCatalog: true,
    };
  }
  const resolved = resolveProviderCreateTarget(registration.provider, agentId, config);
  return resolved.ok
    ? { ok: true, target: { ...resolved.target, pluginOwnerId: registration.pluginId } }
    : resolved;
}

function registrationOrRespond(
  method: string,
  catalogId: string,
  respond: RespondFn,
  context: Pick<GatewayRequestContext, "unavailableGatewayMethods">,
) {
  const registration = catalogRegistrationSnapshot().registrations.find(
    (candidate) => candidate.provider.id === catalogId,
  );
  if (!registration) {
    respondMissingSessionCatalog({ method, catalogId, respond, context });
  }
  return registration;
}

function respondCatalogError(error: unknown, respond: RespondFn): void {
  const details = catalogError(error);
  respondError(respond, ErrorCodes.INVALID_REQUEST, details.message, { details });
}

async function authorizeSessionCatalogThread(
  access: "read" | "mutate",
  provider: SessionCatalogProvider,
  options: Pick<
    GatewayRequestHandlerOptions,
    "client" | "context" | "respond" | "hasCurrentClientAuthority" | "signal"
  > & {
    params: SessionCatalogLocator & { agentId?: string };
  },
) {
  const { params: request, respond, context, client } = options;
  const resolvedAgent = resolveAgentIdOrRespondError({
    rawAgentId: request.agentId,
    respond,
    cfg: context.getRuntimeConfig(),
  });
  if (!resolvedAgent) {
    return null;
  }
  const { agentId } = resolvedAgent;
  const allowHomeFallback = allowProcessHomeFallback(context.logGateway);
  const readVisibility = () =>
    resolveSessionCatalogThreadVisibility({
      access,
      allowProcessHomeFallback: allowHomeFallback,
      audience: provider.audience,
      client,
      context,
      fallbackAgentId: agentId,
      hostId: request.hostId,
      list: (listRequest) => listSessionCatalogProvider(provider, { ...listRequest, agentId }),
      listNodes: createSessionCatalogRequestNodeSnapshot(),
      ...(request.sourceHomeId ? { sourceHomeId: request.sourceHomeId } : {}),
      threadId: request.threadId,
    });
  const sourceVisibility = await readVisibility();
  if (sourceVisibility) {
    const captured = {
      ...sourceVisibility,
      ...(sourceVisibility.source
        ? {
            source: {
              ...sourceVisibility.source,
              entry: structuredClone(sourceVisibility.source.entry),
            },
          }
        : {}),
    };
    const projection = requireSessionRowProjection(context);
    const unboundSnapshot =
      !sourceVisibility.source &&
      !provider.audience &&
      sourceVisibility.visibility.kind === "unrestricted" &&
      !sourceVisibility.visibility.isAdmin
        ? {
            projection,
            sharingRevision: projection.sharingRevision,
            selectionRevision: projection.state.revision,
          }
        : undefined;
    const isCurrent = () =>
      !options.signal?.aborted &&
      options.hasCurrentClientAuthority?.() !== false &&
      isSessionCatalogThreadVisibilityCurrent({
        captured,
        unboundSnapshot,
        audience: provider.audience,
        client,
        context,
        fallbackAgentId: agentId,
      });
    const isAuthorityCurrent = () =>
      !options.signal?.aborted &&
      options.hasCurrentClientAuthority?.() !== false &&
      isSessionCatalogThreadVisibilityCurrent({
        captured,
        audience: provider.audience,
        client,
        context,
        fallbackAgentId: agentId,
      });
    const refreshUnboundRead = async () => {
      if (
        access !== "read" ||
        !unboundSnapshot ||
        isCurrent() ||
        !isAuthorityCurrent() ||
        requireSessionRowProjection(context) !== projection
      ) {
        return;
      }
      // A revision change invalidates the old lookup, not necessarily this thread.
      // Repeat only the locator lookup. Never replay the provider's transcript read.
      const sharing = projection.sharingRevision;
      const selection = projection.state.revision;
      const refreshed = await readVisibility();
      if (
        !refreshed ||
        refreshed.source ||
        refreshed.visibility.kind !== "unrestricted" ||
        refreshed.visibility.isAdmin ||
        !isAuthorityCurrent() ||
        projection.sharingRevision !== sharing ||
        projection.state.revision !== selection
      ) {
        return;
      }
      unboundSnapshot.sharingRevision = sharing;
      unboundSnapshot.selectionRevision = selection;
    };
    return {
      agentId,
      allowProcessHomeFallback: allowHomeFallback,
      refreshUnboundRead,
      sourceVisibility,
      isCurrent,
      isAuthorityCurrent,
    };
  }
  respondError(
    respond,
    ErrorCodes.FORBIDDEN,
    "session catalog thread is not visible to this caller",
  );
  return null;
}

export const sessionCatalogHandlers: GatewayRequestHandlers = {
  "sessions.catalog.list": listSessionCatalogHandler,
  "sessions.catalog.route": defineValidatedGatewayHandler(
    "sessions.catalog.route",
    validateSessionsCatalogRouteParams,
    ({ params, context, client, respond }) => {
      const route = resolveSessionCatalogRoute(
        params,
        client,
        context.getGatewayMethodRegistry?.(),
      );
      if (
        route === null &&
        "routeSegment" in params &&
        context.unavailableGatewayMethods?.size &&
        !isSessionCatalogShareRoutePublished(params.routeSegment)
      ) {
        respondMissingSessionCatalog({
          method: "sessions.catalog.route",
          catalogId: params.routeSegment,
          respond,
          context,
        });
        return;
      }
      respond(true, route);
    },
  ),

  "sessions.catalog.resolve": defineValidatedGatewayHandler(
    "sessions.catalog.resolve",
    validateSessionsCatalogContinueParams,
    async (options) => {
      const provider = registrationOrRespond(
        "sessions.catalog.resolve",
        options.params.catalogId,
        options.respond,
        options.context,
      )?.provider;
      if (!provider) {
        return;
      }
      try {
        const authorization = await authorizeSessionCatalogThread("read", provider, options);
        if (!authorization) {
          return;
        }
        const result = await resolveSessionCatalogGatewayConversation({
          request: options.params,
          provider,
          client: options.client,
          context: options.context,
          assertCurrent: () => {
            options.sessionMutationCommitGuard?.();
            options.signal?.throwIfAborted();
            if (options.hasCurrentClientAuthority?.() === false) {
              throw new Error("Catalog resolution authority expired");
            }
          },
        });
        await authorization.refreshUnboundRead();
        if (!authorization.isCurrent()) {
          respondError(
            options.respond,
            ErrorCodes.FORBIDDEN,
            "session catalog thread is not visible to this caller",
          );
          return;
        }
        if (result.ok) {
          options.respond(true, result.destination);
        } else {
          options.respond(false, undefined, result.error);
        }
      } catch (error) {
        respondCatalogError(error, options.respond);
      }
    },
  ),

  "sessions.catalog.read": defineValidatedGatewayHandler(
    "sessions.catalog.read",
    validateSessionsCatalogReadParams,
    async (options) => {
      const { params: request, respond, context, client } = options;
      const provider = registrationOrRespond(
        "sessions.catalog.read",
        request.catalogId,
        respond,
        context,
      )?.provider;
      if (!provider) {
        return;
      }
      try {
        const authorization = await authorizeSessionCatalogThread("read", provider, options);
        if (!authorization) {
          return;
        }
        const result = await readAuthorizedSessionCatalog({
          request,
          provider,
          ...authorization,
          client,
          context,
        });
        if (!authorization.isCurrent()) {
          respondError(
            respond,
            ErrorCodes.FORBIDDEN,
            "session catalog thread is not visible to this caller",
          );
          return;
        }
        if (!result.ok) {
          respond(false, undefined, result.error);
          return;
        }
        respond(true, result.page);
      } catch (error) {
        respondCatalogError(error, respond);
      }
    },
  ),

  "sessions.catalog.continue": defineValidatedGatewayHandler(
    "sessions.catalog.continue",
    validateSessionsCatalogContinueParams,
    async (options) => {
      const {
        params: request,
        respond,
        client,
        context,
        sessionMutationCommitGuard,
        signal,
      } = options;
      const registration = registrationOrRespond(
        "sessions.catalog.continue",
        request.catalogId,
        respond,
        context,
      );
      if (!registration) {
        return;
      }
      const provider = registration.provider;
      if (!provider.continueSession && !provider.copyToGatewaySession) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "catalog is view-only");
        return;
      }
      try {
        const authorization = await authorizeSessionCatalogThread("mutate", provider, options);
        if (!authorization) {
          return;
        }
        const { catalogId: _catalogId, ...providerRequest } = request;
        const clientScopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
        const providerContinueParams = {
          ...providerRequest,
          agentId: authorization.agentId,
          allowProcessHomeFallback: authorization.allowProcessHomeFallback,
          clientScopes,
        };
        if (provider.copyToGatewaySession) {
          const copied = await copySessionCatalogToGateway({
            request,
            provider,
            providerContinueParams,
            agentId: authorization.agentId,
            clientScopes,
            client,
            context,
            commitGuard: sessionMutationCommitGuard,
            hasCurrentClientAuthority: options.hasCurrentClientAuthority,
            signal,
          });
          if (!copied.ok) {
            respond(false, undefined, copied.error);
          } else {
            respond(true, { sessionKey: copied.sessionKey });
          }
          return;
        }
        const creationError = authorizeGatewaySessionCreation({
          cfg: context.getRuntimeConfig(),
          client,
          agentId: authorization.agentId,
        });
        if (creationError) {
          respond(false, undefined, creationError);
          return;
        }
        const continueSession = provider.continueSession;
        if (!continueSession) {
          throw new Error("catalog cannot continue this session");
        }
        const result = await continueSession(providerContinueParams);
        if (result.conversationBinding) {
          await bindPluginSessionConversation({
            pluginId: registration.pluginId,
            pluginName: registration.pluginName,
            pluginRoot: registration.rootDir?.trim() || registration.source,
            sessionKey: result.sessionKey,
            binding: result.conversationBinding,
            afterBind: result.afterConversationBound,
          });
        }
        const agentId = resolveAgentIdFromSessionKey(result.sessionKey);
        if (result.upstream) {
          await upsertSessionUpstreamLinkAsync(
            {
              sessionKey: result.sessionKey,
              agentId,
              catalogId: request.catalogId,
              hostId: request.hostId,
              threadId: request.threadId,
              upstreamKind: result.upstream.kind,
              upstreamRef: result.upstream.ref,
              marker: result.upstream.marker,
            },
            { assertCommitAllowed: sessionMutationCommitGuard },
          );
        }
        await recordSessionStateEventAsync(
          {
            sessionKey: result.sessionKey,
            agentId,
            kind: "adopted",
            actorType: "human",
            dedupeKey: `adopted:${result.sessionKey}`,
            summary: `adopted from ${request.catalogId}`,
            payload: { catalogId: request.catalogId, hostId: request.hostId },
          },
          { assertCurrent: sessionMutationCommitGuard },
        );
        sessionMutationCommitGuard?.();
        respond(true, { sessionKey: result.sessionKey });
      } catch (error) {
        respondCatalogError(error, respond);
      }
    },
  ),

  "sessions.catalog.startTerminal": defineValidatedGatewayHandler(
    "sessions.catalog.startTerminal",
    validateSessionsCatalogStartTerminalParams,
    async (opts) => {
      const { params: request, respond, context } = opts;
      const config = context.getRuntimeConfig();
      const unavailable =
        config.gateway?.cliAgents?.enabled === false
          ? "CLI agent terminal start is disabled; enable gateway.cliAgents.enabled and retry"
          : !context.isTerminalEnabled()
            ? "terminal is disabled; enable gateway.terminal.enabled and retry"
            : !context.terminalSessions
              ? "terminal is not available; restart the Gateway with terminal support and retry"
              : undefined;
      if (unavailable) {
        respondError(respond, ErrorCodes.UNAVAILABLE, unavailable);
        return;
      }
      const provider = resolveSessionCatalogProvider(request.catalogId);
      if (!provider) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `unknown session catalog: ${request.catalogId}`,
        );
        return;
      }
      if (!provider.startTerminalSession) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "session catalog cannot start terminal sessions; choose a catalog that advertises startTerminal",
        );
        return;
      }
      const creationError = authorizeGatewaySessionCreation({
        cfg: config,
        client: opts.client,
        agentId: request.agentId,
      });
      if (creationError) {
        respond(false, undefined, creationError);
        return;
      }
      let nodeId: string | undefined;
      if (request.hostId && !/^gateway:local(?::[^\s]+)?$/.test(request.hostId)) {
        nodeId = request.hostId.startsWith("node:")
          ? request.hostId.slice("node:".length).trim()
          : undefined;
        if (!nodeId || request.hostId !== `node:${nodeId}`) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            'invalid catalog host; choose "gateway:local" or a listed "node:<id>" host and retry',
          );
          return;
        }
      }
      if (!nodeId) {
        let cwdIsDirectory = false;
        try {
          cwdIsDirectory = path.isAbsolute(request.cwd) && statSync(request.cwd).isDirectory();
        } catch {}
        if (!cwdIsDirectory) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "cwd must be an existing absolute directory; create or choose a worktree and retry",
          );
          return;
        }
      }
      const startTerminalSession = provider.startTerminalSession;
      const { openTerminalSession, CATALOG_TERMINAL_INITIAL_SIZE } = await import("./terminal.js");
      await openTerminalSession(opts, {
        agentId: request.agentId,
        requireCliAgents: true,
        ...CATALOG_TERMINAL_INITIAL_SIZE,
        ...(nodeId ? { catalogNodeId: nodeId } : {}),
        ...(!nodeId ? { requiredCwd: request.cwd } : {}),
        failureHint: "check the selected CLI, host, and terminal configuration, then retry",
        resolveCatalogPlan: async () => {
          const plan = await startTerminalSession.call(provider, {
            allowProcessHomeFallback: allowsProcessHomeSessionScan(),
            agentId: request.agentId,
            ...(request.hostId ? { hostId: request.hostId } : {}),
            cwd: request.cwd,
            ...(request.initialMessage !== undefined
              ? { initialMessage: request.initialMessage }
              : {}),
            ...(nodeId ? { nodeId } : {}),
          });
          if (plan.cwd !== request.cwd) {
            throw new Error(
              "session catalog did not preserve the requested cwd; choose the worktree again and retry",
            );
          }
          if (nodeId && (plan.kind !== "node" || plan.nodeId !== nodeId)) {
            throw new Error(
              "session catalog cannot start on the selected node; choose a supported host and retry",
            );
          }
          if (!nodeId && plan.kind !== "local") {
            throw new Error(
              'session catalog returned a remote plan for the local host; select its "node:<id>" host and retry',
            );
          }
          return plan;
        },
        catalogFailureMessage: "catalog terminal start failed",
      });
    },
  ),

  "sessions.catalog.import": defineValidatedGatewayHandler(
    "sessions.catalog.import",
    validateSessionsCatalogImportParams,
    async (options) => {
      const { params: request, respond, client, context, sessionMutationCommitGuard } = options;
      const provider = registrationOrRespond(
        "sessions.catalog.import",
        request.catalogId,
        respond,
        context,
      )?.provider;
      if (!provider) {
        return;
      }
      try {
        const authorize = () => authorizeSessionCatalogThread("read", provider, options);
        const authorization = await authorize();
        if (!authorization) {
          return;
        }
        const creationError = authorizeGatewaySessionCreation({
          cfg: context.getRuntimeConfig(),
          client,
          agentId: authorization.agentId,
        });
        if (creationError) {
          respond(false, undefined, creationError);
          return;
        }
        const imported = await importAuthorizedSessionCatalog({
          request,
          provider,
          ...authorization,
          client,
          context,
          reauthorize: async () => {
            const current = await authorize();
            if (!current) {
              return null;
            }
            if (
              current.agentId !== authorization.agentId ||
              current.allowProcessHomeFallback !== authorization.allowProcessHomeFallback
            ) {
              throw new Error("Session catalog source ownership changed; retry the import");
            }
            return current.sourceVisibility;
          },
          commitGuard: sessionMutationCommitGuard,
        });
        if (imported) {
          if (imported.ok) {
            respond(true, imported.result);
          } else {
            respond(false, undefined, imported.error);
          }
        }
      } catch (error) {
        respondCatalogError(error, respond);
      }
    },
  ),

  "sessions.catalog.archive": defineValidatedGatewayHandler(
    "sessions.catalog.archive",
    validateSessionsCatalogArchiveParams,
    async (options) => {
      const { params: request, respond, context } = options;
      const provider = registrationOrRespond(
        "sessions.catalog.archive",
        request.catalogId,
        respond,
        context,
      )?.provider;
      if (!provider) {
        return;
      }
      if (!provider.archive) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "catalog cannot archive");
        return;
      }
      try {
        const authorization = await authorizeSessionCatalogThread("mutate", provider, options);
        if (!authorization) {
          return;
        }
        const { catalogId: _catalogId, ...providerRequest } = request;
        const result = await provider.archive({
          ...providerRequest,
          agentId: authorization.agentId,
          allowProcessHomeFallback: authorization.allowProcessHomeFallback,
        });
        retireSessionCatalogLists(context.getRuntimeConfig());
        respond(true, result);
      } catch (error) {
        respondCatalogError(error, respond);
      }
    },
  ),
};
