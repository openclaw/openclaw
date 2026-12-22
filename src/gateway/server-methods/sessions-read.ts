import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateSessionsListParams,
  validateSessionsPreviewParams,
  validateSessionsResolveParams,
  validateSessionsSearchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { canonicalSessionKeyMigrationRequiredError } from "../../config/sessions/session-canonical-key.js";
import {
  readSessionEntriesFromStoreInWorker,
  readSessionEntrySummariesInWorker,
} from "../../config/sessions/session-entry-read-runtime.js";
import { SessionTranscriptColdError } from "../../config/sessions/session-transcript-cold-error.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import { resolveExistingAgentSessionStoreTargetsAsync } from "../../config/sessions/targets-runtime.js";
import type { SessionStoreTarget } from "../../config/sessions/targets.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  normalizeAgentIdSelectorStrict,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { errorShapeFromError } from "../error-shape.js";
import { hasOperatorBoundary, operatorSessionCap } from "../operator-role-policy.js";
import { readSessionMemberProfile } from "../session-member-profile.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveRequestedSessionAgentId as resolveRequestedGlobalAgentId } from "../session-request-agent.js";
import { withReadySessionRows, type SessionRowReadView } from "../session-row-prepared-read.js";
import {
  getSessionRowProjection,
  requireSessionRowProjection,
} from "../session-row-projection-access.js";
import type { MaterializedRow } from "../session-row-projection-record.js";
import { hasSessionReadAccessChanged } from "../session-sharing-policy.js";
import {
  authorizeIncognitoSessionTarget,
  createSessionListEntryFilter,
  createSessionDirectEntryFilter,
  isGatewayAdmin,
  prepareSessionSharing,
} from "../session-sharing.js";
import { resolveSessionStoreAgentId } from "../session-store-key.js";
import { readSessionPreviewItemsFromTranscriptAsync } from "../session-transcript-preview.js";
import {
  listProjectedSessions,
  type SessionsPreviewEntry,
  type SessionsPreviewResult,
} from "../session-utils.js";
import { withPreparedSessionResolve } from "../sessions-resolve.js";
import { startSlowRequestDiagnostics } from "../slow-request-diagnostics.js";
import { transcriptWorkerMemoryErrorMessage } from "../worker-overload-error.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { createPreparedReadHandler } from "./prepared-read.js";
import { PERSONAL_PIN_PROFILE_REQUIRED, prepareSessionPinRead } from "./session-pin-requester.js";
import { startSessionListDiagnostics } from "./sessions-list-diagnostics.js";
import { sessionMaintenanceHandlers } from "./sessions-maintenance.js";
import { sessionByKeyReadHandlers } from "./sessions-read-by-key.js";
import { searchProjectedSessionTranscripts } from "./sessions-search-projected.js";
import { searchRecallSessionTranscripts } from "./sessions-search-recall.js";
import { resolveSessionSearchScope } from "./sessions-search-scope.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

function sessionSearchError(error: unknown) {
  if (error instanceof SessionMutationAuthorizationChangedError) {
    throw error;
  }
  return errorShapeFromError(ErrorCodes.UNAVAILABLE, error, {
    message:
      transcriptWorkerMemoryErrorMessage(error, "sessions.search") ?? formatErrorMessage(error),
  });
}

export const sessionReadHandlers: GatewayRequestHandlers = {
  "sessions.search": async (options) => {
    const { params, respond, context, client, sessionMutationAuthorization } = options;
    if (!assertValidParams(params, validateSessionsSearchParams, "sessions.search", respond)) {
      return;
    }
    const query = params.query.trim();
    if (!query) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "query must not be empty"));
      return;
    }
    using timing =
      context.logGateway &&
      startSlowRequestDiagnostics<
        | "preflight"
        | "recall"
        | "pins"
        | "prepareSelection"
        | "select"
        | "transcripts"
        | "titles"
        | "rows"
        | "unscoped"
        | "response"
      >(context.logGateway, "slow session search", "sessions.search", "preflight");
    if (params.recall) {
      timing?.mark("recall");
      await searchRecallSessionTranscripts({
        query,
        limit: params.limit,
        recall: params.recall,
        projection: requireSessionRowProjection(context),
        client: client ?? null,
        onResult: (result) => {
          timing?.mark("response");
          sessionMutationAuthorization?.assertCurrent();
          respond(true, result);
        },
      });
      return;
    }
    if (params.scope !== undefined) {
      const agentId = params.scope.agentId;
      if (agentId?.trim() && !normalizeAgentIdSelectorStrict(agentId).ok) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `Unknown agent id "${agentId}"`),
        );
        return;
      }
      try {
        const pins = prepareSessionPinRead(options);
        if (!pins.canFilter && params.scope.pinned !== undefined) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.FORBIDDEN, PERSONAL_PIN_PROFILE_REQUIRED),
          );
          return;
        }
        timing?.mark("pins");
        await searchProjectedSessionTranscripts({
          personalPins: await pins.read(),
          query,
          limit: params.limit,
          scope: params.scope,
          context,
          client: client ?? null,
          onPhase: timing?.mark,
          onResult: (result) => {
            timing?.mark("response");
            pins.assertCurrent?.();
            sessionMutationAuthorization?.assertCurrent();
            respond(true, result);
          },
        });
      } catch (error) {
        respond(false, undefined, sessionSearchError(error));
      }
      return;
    }
    timing?.mark("unscoped");
    const discoveredTargets = new Map<string, Promise<readonly SessionStoreTarget[]>>();
    const prepareSearch = async () => {
      sessionMutationAuthorization?.assertCurrent();
      const cfg = context.getRuntimeConfig();
      const policyConfig = context.getCommittedRuntimeConfig?.() ?? cfg;
      const scope = resolveSessionSearchScope(cfg, params);
      if (!scope.ok) {
        respond(false, undefined, scope.error);
        return undefined;
      }
      const { agentId, configured, requestedAgentId, sessionKeys } = scope;
      const restrictIncognito =
        Boolean(gatewayClientSessionCreator(client)) && !isGatewayAdmin(client);
      const restrictRoleVisibility =
        hasOperatorBoundary(client, policyConfig) &&
        Boolean(createSessionListEntryFilter({ client, cfg: policyConfig }));
      const membershipProjection =
        operatorSessionCap(client, policyConfig) === "invited"
          ? requireSessionRowProjection(context)
          : undefined;
      if (membershipProjection) {
        await membershipProjection.prepareSelection();
        await membershipProjection.prepareMembership();
      }
      const restrictVisibility = restrictIncognito || restrictRoleVisibility;
      if (requestedAgentId && !params.sessionKeys && configured) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "agentId requires sessionKeys"),
        );
        return undefined;
      }
      const scopedSessionKeys = configured
        ? sessionKeys
        : sessionKeys?.filter((sessionKey) => {
            const sessionAgentId =
              requestedAgentId && (sessionKey === "global" || sessionKey === "unknown")
                ? requestedAgentId
                : resolveSessionStoreAgentId(cfg, sessionKey);
            return sessionAgentId === agentId;
          });
      const discoveryKey = JSON.stringify([agentId, cfg.session?.store]);
      let discovery = discoveredTargets.get(discoveryKey);
      if (!configured && !discovery) {
        discovery = resolveExistingAgentSessionStoreTargetsAsync(cfg, agentId);
        discoveredTargets.set(discoveryKey, discovery);
      }
      const searchTargets = configured
        ? [{ agentId, storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }) }]
        : await discovery!;
      if (!configured && (searchTargets.length === 0 || scopedSessionKeys?.length === 0)) {
        respond(true, { results: [] }, undefined);
        return undefined;
      }
      const entriesByTarget = restrictVisibility
        ? await Promise.all(
            searchTargets.map(async (target) =>
              scopedSessionKeys
                ? (
                    await readSessionEntriesFromStoreInWorker({
                      ...target,
                      sessionKeys: scopedSessionKeys,
                      projection: "list",
                    })
                  ).entries
                : readSessionEntrySummariesInWorker({
                    ...target,
                    fields: [
                      "access",
                      "createdActor",
                      "visibility",
                      "incognito",
                      "lifecycleRevision",
                    ],
                  }),
            ),
          )
        : undefined;
      return () => {
        const currentPolicyConfig =
          context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig();
        const roleVisibilityFilter = hasOperatorBoundary(client, currentPolicyConfig)
          ? createSessionListEntryFilter({ client, cfg: currentPolicyConfig })
          : undefined;
        const entries = new Map<string, SessionEntry>();
        if (roleVisibilityFilter) {
          for (const rows of entriesByTarget ?? []) {
            for (const { sessionKey, entry } of rows) {
              const parsed = parseAgentSessionKey(sessionKey);
              if (
                isIncognitoSessionKey(sessionKey) ||
                (parsed && normalizeAgentId(parsed.agentId) !== agentId)
              ) {
                continue;
              }
              if (entries.has(sessionKey)) {
                throw canonicalSessionKeyMigrationRequiredError(
                  `duplicate rows resolve to canonical session key ${sessionKey}`,
                );
              }
              entries.set(sessionKey, entry);
            }
          }
        }
        const profileId = gatewayClientSessionCreator(client)?.id;
        const canSearchSessionKey = (
          sessionKey: string,
          entry: SessionEntry | undefined,
          target: SessionStoreTarget,
        ) => {
          if (
            isIncognitoSessionKey(sessionKey) &&
            authorizeIncognitoSessionTarget({
              client: client ?? null,
              sessionKey,
              target: null,
            }) !== null
          ) {
            return false;
          }
          if (!roleVisibilityFilter) {
            return true;
          }
          const lookup = { key: sessionKey, agentId: target.agentId, storePath: target.storePath };
          if (membershipProjection) {
            const current = membershipProjection.sharingTargetState(lookup);
            if (
              current.status !== "ready" ||
              hasSessionReadAccessChanged(entry, current.target.entry)
            ) {
              return false;
            }
          }
          const membership = membershipProjection?.readMembership(lookup);
          return Boolean(
            entry &&
            roleVisibilityFilter(
              sessionKey,
              entry,
              readSessionMemberProfile(profileId, membership).present,
            ),
          );
        };
        return searchTargets.flatMap((target, index) => {
          const candidateKeys =
            scopedSessionKeys ?? entriesByTarget?.[index]?.map(({ sessionKey }) => sessionKey);
          const targetSessionKeys = candidateKeys?.filter((sessionKey) => {
            const parsed = parseAgentSessionKey(sessionKey);
            return (
              (!parsed || normalizeAgentId(parsed.agentId) === agentId) &&
              canSearchSessionKey(sessionKey, entries.get(sessionKey), target)
            );
          });
          if (targetSessionKeys?.length === 0) {
            return [];
          }
          return [
            {
              ...target,
              query,
              limit: configured ? params.limit : 25,
              ...(targetSessionKeys ? { sessionKeys: targetSessionKeys } : {}),
            },
          ];
        });
      };
    };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const selectRequests = await prepareSearch();
        if (!selectRequests) {
          return;
        }
        const requests = selectRequests();
        const targetResults = await Promise.all(
          requests.map((request) => searchSessionTranscripts(request)),
        );
        const selectCurrent = await prepareSearch();
        if (!selectCurrent) {
          return;
        }
        const current = selectCurrent();
        if (JSON.stringify(current) !== JSON.stringify(requests)) {
          continue;
        }
        const archivedTranscriptsExcluded = targetResults.reduce(
          (count, result) => count + (result.archivedTranscriptsExcluded ?? 0),
          0,
        );
        const limit = params.limit ?? 10;
        const sortedHits = targetResults
          .flatMap((result) => result.hits)
          // oxlint-disable-next-line unicorn/no-array-sort -- flatMap returns a fresh, private array.
          .sort(
            (left, right) =>
              right.score - left.score ||
              right.timestamp - left.timestamp ||
              left.messageId.localeCompare(right.messageId),
          );
        const seenHits = new Set<string>();
        const hits = sortedHits.filter((hit) => {
          const identity = `${hit.sessionKey}\u0000${hit.sessionId}\u0000${hit.messageId}`;
          if (seenHits.has(identity)) {
            return false;
          }
          seenHits.add(identity);
          return true;
        });
        sessionMutationAuthorization?.assertCurrent();
        respond(true, {
          results: hits.slice(0, limit),
          ...(archivedTranscriptsExcluded ? { archivedTranscriptsExcluded } : {}),
          ...(targetResults.some((result) => result.indexing) ? { indexing: true } : {}),
          ...(targetResults.some((result) => result.truncated) || hits.length > limit
            ? { truncated: true }
            : {}),
        });
        return;
      }
      throw new Error("Session search scope changed while reading; retry the request");
    } catch (error) {
      respond(false, undefined, sessionSearchError(error));
    }
  },
  "sessions.list": createPreparedReadHandler((args) => {
    const { params, client, context } = args;
    const diagnostics = startSessionListDiagnostics(
      args.respond,
      args.req.method === "sessions.subscribe" ? "sessions.subscribe" : "sessions.list",
      params,
    );
    const respondToCaller = diagnostics?.respond ?? args.respond;
    try {
      if (
        !assertValidParams(params, validateSessionsListParams, "sessions.list", respondToCaller)
      ) {
        diagnostics?.finish("returned");
        return undefined;
      }
      const projection = requireSessionRowProjection(context);
      const pins = prepareSessionPinRead(args, params);
      if (!pins.canFilter && params.pinned !== undefined) {
        respondToCaller(
          false,
          undefined,
          errorShape(ErrorCodes.FORBIDDEN, PERSONAL_PIN_PROFILE_REQUIRED),
        );
        diagnostics?.finish("returned");
        return undefined;
      }
      const assertCurrent = () => {
        args.sessionMutationAuthorization?.assertCurrent();
        pins.assertCurrent?.();
      };
      return {
        shareable: pins.shareable,
        respond: respondToCaller,
        assertCurrent,
        beforeRespond: () => {
          if (
            client?.connId &&
            !hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.SESSION_ROW_DELTAS)
          ) {
            context.forgetConnectionAncestors(client.connId);
          }
        },
        release: (outcome) => diagnostics?.finish(outcome),
        run: async (respond) => {
          await listProjectedSessions({
            personalPins: await pins.read(),
            projection,
            opts: params,
            context,
            client,
            acceptsSerializedJson: args.acceptsSerializedJson,
            diagnostics,
            onResult: (result) => {
              assertCurrent();
              respond(true, result);
            },
          });
        },
      };
    } catch (error) {
      diagnostics?.finish("threw");
      throw error;
    }
  }),
  "sessions.preview": defineValidatedGatewayHandler(
    "sessions.preview",
    validateSessionsPreviewParams,
    async ({ params, respond, context, client, sessionMutationAuthorization }) => {
      const keys = params.keys
        .map((key) => normalizeOptionalString(key))
        .filter((key): key is string => Boolean(key))
        .slice(0, 64);
      const limit = params.limit ?? 12;
      const maxChars = params.maxChars ?? 240;

      if (keys.length === 0) {
        respond(true, { ts: Date.now(), previews: [] } satisfies SessionsPreviewResult, undefined);
        return;
      }

      const projection = requireSessionRowProjection(context);
      const withPreviewRows = <T>(
        requestedKeys: readonly string[],
        consume: (read: SessionRowReadView) => T,
      ): Promise<T> =>
        withReadySessionRows(
          projection,
          (cfg) =>
            requestedKeys.flatMap((key) => {
              const agent = resolveRequestedGlobalAgentId(cfg, key, undefined, "read");
              return agent.ok ? [{ key, agentId: agent.agentId }] : [];
            }),
          consume,
        );
      const previewVisibilityFilter = (
        cfg: SessionRowReadView["state"]["policyConfig"],
        row?: MaterializedRow,
      ) => {
        if (!hasOperatorBoundary(client, cfg)) {
          return undefined;
        }
        const ordinary = createSessionDirectEntryFilter({
          client,
          cfg,
          membership: row?.membership,
        });
        return (key: string | undefined, entry: SessionEntry) =>
          ordinary?.(key, entry) !== false ||
          prepareSessionSharing({ client, cfg }).directEntryFilter?.(key, entry) === true;
      };
      const previews: SessionsPreviewEntry[] = [];
      const buffered: Array<{
        preview: SessionsPreviewEntry;
        record: MaterializedRow;
        generation: MaterializedRow["generation"];
        sessionId: string;
        lifecycleRevision?: string;
      }> = [];

      for (const key of keys) {
        if (previews.length > 0) {
          await yieldToEventLoop();
        }
        const requestedAgent = resolveRequestedGlobalAgentId(
          context.getRuntimeConfig(),
          key,
          undefined,
          "read",
        );
        if (!requestedAgent.ok) {
          respond(false, undefined, requestedAgent.error);
          return;
        }
        const preview: SessionsPreviewEntry = { key, status: "missing", items: [] };
        previews.push(preview);
        try {
          const record = await withPreviewRows([key], (read) => {
            sessionMutationAuthorization?.assertCurrent();
            const { cfg, policyConfig } = read.state;
            const currentAgent = resolveRequestedGlobalAgentId(cfg, key, undefined, "read");
            if (!currentAgent.ok) {
              return undefined;
            }
            const current = read.describe({ key, agentId: currentAgent.agentId });
            const visibilityFilter = previewVisibilityFilter(policyConfig, current);
            return current?.entry.sessionId &&
              visibilityFilter?.(current.key, current.entry) !== false
              ? current
              : undefined;
          });
          if (!record) {
            continue;
          }
          buffered.push({
            preview,
            record,
            generation: record.generation,
            sessionId: record.entry.sessionId,
            lifecycleRevision: record.entry.lifecycleRevision,
          });
          preview.items = await readSessionPreviewItemsFromTranscriptAsync(
            {
              agentId: record.agentId,
              sessionEntry: record.entry,
              sessionId: record.entry.sessionId,
              sessionKey: record.key,
              storePath: record.storeTarget.storePath,
            },
            limit,
            maxChars,
          );
          preview.status = preview.items.length > 0 ? "ok" : "empty";
        } catch (error) {
          if (error instanceof SessionMutationAuthorizationChangedError) {
            throw error;
          }
          preview.status = error instanceof SessionTranscriptColdError ? "cold" : "error";
        }
      }

      await withPreviewRows(
        buffered.map(({ preview }) => preview.key),
        (read) => {
          sessionMutationAuthorization?.assertCurrent();
          const { cfg, policyConfig } = read.state;
          for (const previous of buffered) {
            const agent = resolveRequestedGlobalAgentId(
              cfg,
              previous.preview.key,
              undefined,
              "read",
            );
            const current = agent.ok
              ? read.describe(
                  { key: previous.preview.key, agentId: agent.agentId },
                  previous.record,
                )
              : undefined;
            const visibilityFilter = previewVisibilityFilter(policyConfig, current);
            if (
              !current ||
              current.agentId !== previous.record.agentId ||
              current.key !== previous.record.key ||
              current.storeTarget.storePath !== previous.record.storeTarget.storePath ||
              current.generation !== previous.generation ||
              current.entry.sessionId !== previous.sessionId ||
              current.entry.lifecycleRevision !== previous.lifecycleRevision ||
              visibilityFilter?.(current.key, current.entry) === false
            ) {
              previous.preview.status = "missing";
              previous.preview.items = [];
            }
          }
          respond(true, { ts: Date.now(), previews } satisfies SessionsPreviewResult, undefined);
        },
      );
    },
  ),
  "sessions.resolve": defineValidatedGatewayHandler(
    "sessions.resolve",
    validateSessionsResolveParams,
    async ({ params, respond, context, client, sessionMutationAuthorization }) => {
      const projection = requireSessionRowProjection(context);
      await withPreparedSessionResolve(
        {
          projection,
          client,
          p: params,
          isCurrent: () => getSessionRowProjection(context) === projection,
        },
        (resolved) => {
          sessionMutationAuthorization?.assertCurrent();
          if (!resolved.ok) {
            respond(false, undefined, resolved.error);
            return;
          }
          if ("missing" in resolved) {
            respond(true, { ok: false }, undefined);
            return;
          }
          if ("ambiguous" in resolved) {
            respond(true, { ok: false, candidates: resolved.candidates }, undefined);
            return;
          }
          respond(true, resolved, undefined);
        },
      );
    },
  ),
  ...sessionByKeyReadHandlers,
  ...sessionMaintenanceHandlers,
};

export const sessionsListHandler = sessionReadHandlers["sessions.list"]!;
