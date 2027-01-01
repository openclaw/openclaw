import { parseBoolean } from "@openclaw/normalization-core/boolean-coercion";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import pMap from "p-map";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { SessionsListParamsSchema } from "../../../packages/gateway-protocol/src/schema/sessions-list.js";
import { SessionRunStatusSchema } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { deriveSessionTitle, prepareSessionTitleRead } from "../../gateway/session-utils-core.js";
import {
  createSessionVisibilityDecisionChecker,
  renderCreatorReadAudienceRefusal,
} from "../../plugin-sdk/session-visibility-internal.js";
import { classifySessionKeyShape, isIncognitoSessionKey } from "../../routing/session-key.js";
import { getSessionStateVersions } from "../../sessions/session-state-events.js";
import { largestFittingValue } from "../../shared/largest-fitting-value.js";
import {
  type SessionToolInventoryPage,
  sessionToolInventoryPages,
  sessionToolListPages,
} from "../../shared/session-tool-list-page.js";
import { resolveSessionAgentIds } from "../agent-scope.js";
import { requesterProfileSchema, stringEnum } from "../schema/typebox.js";
import {
  describeSessionLinkRule,
  describeSessionsListTool,
  describeSessionVisibilityScope,
  SESSION_LINK_RULE_DESCRIPTION,
  SESSIONS_LIST_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
import { stripToolMessages } from "./chat-history-text.js";
import type { AnyAgentTool } from "./common.js";
import {
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readStringArrayParam,
  readToolStringParam,
  textResult,
} from "./common.js";
import {
  resolveGatewayToolOperatorSelection,
  wrapGatewayPersonalToolExecution,
} from "./gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  getInProcessGatewayToolContext,
  hasGatewayToolRoutingContext,
  type AgentToolGatewayRequestCaller as GatewayCaller,
} from "./in-process-gateway.js";
import { resolveSessionToolTargetAgentId } from "./scoped-session-access.js";
import {
  classifySessionListKind,
  deriveChannel,
  resolveDisplaySessionKey,
  resolveInternalSessionKey,
  resolveSessionReadToolContext,
  SESSION_LIST_KINDS,
  SessionListRowSchema,
  sessionToolActivity,
  type GatewaySessionListRow,
  type SessionListRow,
} from "./sessions-helpers.js";
import {
  isPrivateSessionHiddenFromRequester,
  readPrivateLineageEntries,
} from "./sessions-private-target.js";

const SessionsListToolSchema = Type.Object({
  user: requesterProfileSchema({ defaultToTurnOwner: true }),
  kinds: Type.Optional(Type.Array(stringEnum(SESSION_LIST_KINDS))),
  limit: SessionsListParamsSchema.properties.limit,
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  activeMinutes: SessionsListParamsSchema.properties.activeMinutes,
  activeOnly: SessionsListParamsSchema.properties.activeOnly,
  excludeSubagents: SessionsListParamsSchema.properties.excludeSubagents,
  relationship: Type.Optional(
    stringEnum(["owned", "created", "involving"], {
      description:
        "Relation to the authenticated requesting user; unavailable without a trusted user identity.",
    }),
  ),
  ownerId: SessionsListParamsSchema.properties.ownerId,
  creatorId: SessionsListParamsSchema.properties.creatorId,
  projectId: SessionsListParamsSchema.properties.projectId,
  workspaceDir: SessionsListParamsSchema.properties.workspaceDir,
  group: SessionsListParamsSchema.properties.group,
  pinned: SessionsListParamsSchema.properties.pinned,
  hasBoard: SessionsListParamsSchema.properties.hasBoard,
  messageLimit: Type.Optional(Type.Integer({ minimum: 0 })),
  label: Type.Optional(Type.String({ minLength: 1 })),
  agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  search: Type.Optional(Type.String({ minLength: 1 })),
  archived: SessionsListParamsSchema.properties.archived,
  includeDerivedTitles: SessionsListParamsSchema.properties.includeDerivedTitles,
  includeLastMessage: SessionsListParamsSchema.properties.includeLastMessage,
});

const SessionsListOutputSchema = Type.Object(
  {
    batchInventory: Type.Optional(Type.Literal(true)),
    count: Type.Number(),
    sessions: Type.Array(SessionListRowSchema),
    hasMore: Type.Boolean(),
    nextOffset: Type.Optional(Type.Integer({ minimum: 0 })),
    limitApplied: Type.Integer({ minimum: 1, maximum: 200 }),
    truncationReason: Type.Optional(stringEnum(["scan-limit", "byte-limit"])),
    enrichmentOmitted: Type.Optional(
      Type.Boolean({
        description:
          "Inline messages and chat previews were omitted to fit the byte budget; read session history separately.",
      }),
    ),
    sessionLinkRule: Type.Optional(Type.String({ description: SESSION_LINK_RULE_DESCRIPTION })),
    visibility: Type.Optional(
      Type.Object(
        {
          mode: Type.Union([Type.Literal("self"), Type.Literal("tree"), Type.Literal("agent")]),
          restricted: Type.Literal(true),
          warning: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const SESSIONS_LIST_TRANSCRIPT_FIELD_ROWS = 100;
const SESSIONS_LIST_MAX_SCAN_PAGES = 5;
const SESSIONS_LIST_MAX_RESULT_BYTES = 64 * 1024;

function projectInventoryActor(actor: NonNullable<SessionListRow["createdActor"]>) {
  const { type, id, label, identity } = actor;
  return { type, id, label, identity };
}

export function createSessionsListTool(opts?: {
  compact?: (page: unknown) => boolean;
  inventoryScan?: (offset: number, fullInventory: boolean, archived: boolean | "all") => unknown;
  agentSessionKey?: string;
  sessionReadAgentOnly?: boolean;
  excludeSessionKey?: string;
  requesterAgentIdOverride?: string;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  callGateway?: GatewayCaller;
  sessionLinkBase?: string;
  requesterProfileId?: string;
  gatewayBacked?: boolean;
  requireSessionReadOwner?: boolean;
}): AnyAgentTool {
  const tool: AnyAgentTool = {
    label: "Sessions",
    name: "sessions_list",
    displaySummary: SESSIONS_LIST_TOOL_DISPLAY_SUMMARY,
    description: describeSessionsListTool({
      sessionLinkBase: opts?.sessionLinkBase,
      gatewayBacked: opts?.gatewayBacked,
    }),
    parameters:
      opts?.gatewayBacked === false
        ? Type.Omit(SessionsListToolSchema, ["activeOnly", "pinned"])
        : SessionsListToolSchema,
    outputSchema: SessionsListOutputSchema,
    execute: wrapGatewayPersonalToolExecution(async (_toolCallId, args, signal) => {
      const params = args as Record<string, unknown>;
      const gatewayContext = getInProcessGatewayToolContext();
      if (params.activeOnly === true && opts?.gatewayBacked === false) {
        throw new Error("activeOnly requires a Gateway-backed inventory with live run state");
      }
      const {
        cfg,
        mainKey,
        alias,
        effectiveRequesterKey,
        mainSessionKey,
        restrictToSpawned,
        sessionVisibility: visibility,
        a2aPolicy,
        creatorReads,
      } = await resolveSessionReadToolContext(
        opts,
        opts?.callGateway ?? callAgentToolGatewayRequest,
      );
      const requesterAgentId = resolveSessionAgentIds({
        config: cfg,
        sessionKey: effectiveRequesterKey,
        agentId: opts?.requesterAgentIdOverride,
      }).sessionAgentId;
      const kindsRaw = readStringArrayParam(params, "kinds")?.map((value) => value.toLowerCase());
      const requestedKinds = params.kinds;
      const allowedKinds =
        (Array.isArray(requestedKinds) || typeof requestedKinds === "string") &&
        requestedKinds.length > 0
          ? new Set(kindsRaw)
          : undefined;

      const limit = readPositiveIntegerParam(params, "limit");
      const initialOffset = readNonNegativeIntegerParam(params, "offset") ?? 0;
      const activeMinutes = readPositiveIntegerParam(params, "activeMinutes");
      const messageLimit = Math.min(readNonNegativeIntegerParam(params, "messageLimit") ?? 0, 20);
      const label = readToolStringParam(params, "label");
      const agentId = opts?.sessionReadAgentOnly
        ? requesterAgentId
        : readToolStringParam(params, "agentId");
      const search = readToolStringParam(params, "search");
      const archived = params.archived === "all" ? "all" : parseBoolean(params.archived) === true;
      const profileParams = opts?.sessionReadAgentOnly ? {} : params;
      const activeOnly = !opts?.sessionReadAgentOnly && params.activeOnly === true;
      const relationship = readToolStringParam(profileParams, "relationship", {
        required: profileParams.relationship !== undefined,
      });
      if (relationship && !["owned", "created", "involving"].includes(relationship)) {
        throw new Error("relationship must be owned, created, or involving");
      }
      const profileId =
        resolveGatewayToolOperatorSelection().operatorAuthority?.profileId ??
        opts?.requesterProfileId?.trim();
      if (relationship && !profileId) {
        throw new Error(
          "relationship requires an authenticated requesting user; use an explicit ownerId or creatorId instead",
        );
      }
      const ownerId = readToolStringParam(profileParams, "ownerId", {
        required: profileParams.ownerId !== undefined,
      });
      const creatorId = readToolStringParam(profileParams, "creatorId", {
        required: profileParams.creatorId !== undefined,
      });
      const projectId = readToolStringParam(params, "projectId", {
        required: params.projectId !== undefined,
      });
      const workspaceDir = readToolStringParam(params, "workspaceDir", {
        required: params.workspaceDir !== undefined,
      });
      const includeDerivedTitles = params.includeDerivedTitles === true;
      const includeLastMessage = params.includeLastMessage === true;
      const gatewayCall = opts?.callGateway ?? callAgentToolGatewayRequest;
      const requireSessionReadOwner =
        opts?.requireSessionReadOwner === true ||
        Boolean(gatewayContext) ||
        hasGatewayToolRoutingContext();
      const hydrateTranscriptFieldsAfterFiltering = includeDerivedTitles || includeLastMessage;
      const visibilityGuard = createSessionVisibilityDecisionChecker({
        action: "list",
        defaultAgentId: requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        mainSessionKey,
        sessionReadAgentOnly: opts?.sessionReadAgentOnly,
        visibility,
        a2aPolicy,
        creatorReads,
      });
      let creatorReadRefused = false;
      const visibleReference = (key: string, parentSessionKey?: string) => {
        if (isIncognitoSessionKey(key)) {
          return undefined;
        }
        try {
          const referenceAgentId = resolveSessionToolTargetAgentId({
            cfg,
            targetSessionKey: key,
            requesterAgentId,
          });
          if (
            !visibilityGuard.check({ key, agentId: referenceAgentId, parentSessionKey }).allowed
          ) {
            return undefined;
          }
          return resolveDisplaySessionKey({ key, alias, mainKey });
        } catch {
          return undefined;
        }
      };
      const sessions: Array<{
        entry: GatewaySessionListRow;
        agentId: string;
        offset: number;
        kind: ReturnType<typeof classifySessionListKind>;
      }> = [];
      const seenSessions = new Set<string>();
      const fullInventory =
        agentId === requesterAgentId &&
        params.excludeSubagents === true &&
        !allowedKinds &&
        !activeMinutes &&
        !activeOnly &&
        !search &&
        !label &&
        !relationship &&
        !ownerId &&
        !creatorId &&
        !projectId &&
        !workspaceDir &&
        typeof params.group !== "string" &&
        typeof params.pinned !== "boolean" &&
        typeof params.hasBoard !== "boolean";
      const scan = opts?.inventoryScan?.(initialOffset, fullInventory, archived);
      const inventory: SessionToolInventoryPage | undefined =
        scan && typeof scan === "object" ? { scan, pending: [] } : undefined;
      let unstable = false;
      const outputLimit = Math.min(limit ?? 100, 200);
      const splitFirstPage = requireSessionReadOwner && Boolean(search) && outputLimit < 200;
      let offset = initialOffset;
      let nextOffset: number | undefined;
      for (let pageIndex = 0; sessions.length < outputLimit; pageIndex += 1) {
        const pageSize = inventory
          ? outputLimit
          : splitFirstPage && pageIndex < 2
            ? pageIndex === 0
              ? outputLimit
              : 200 - outputLimit
            : 200;
        const pageParams = {
          limit: pageSize,
          offset,
          activeMinutes,
          label,
          agentId,
          search,
          archived,
          activeOnly,
          excludeSubagents: params.excludeSubagents === true,
          ownerId,
          creatorId,
          profileRelation: relationship && profileId ? { profileId, relationship } : undefined,
          projectId,
          workspaceDir,
          group: typeof params.group === "string" ? params.group : undefined,
          pinned: typeof params.pinned === "boolean" ? params.pinned : undefined,
          hasBoard: typeof params.hasBoard === "boolean" ? params.hasBoard : undefined,
          includeDerivedTitles: false,
          includeLastMessage: false,
          includeGlobal: !restrictToSpawned,
          includeUnknown: !restrictToSpawned,
          spawnedBy: restrictToSpawned ? effectiveRequesterKey : undefined,
        };
        if (search) {
          sessionToolListPages.add(pageParams);
        }
        if (inventory) {
          inventory.verify = undefined;
          inventory.accept = undefined;
          sessionToolInventoryPages.set(pageParams, inventory);
        }
        const page = await gatewayCall<{
          sessions?: GatewaySessionListRow[];
          hasMore?: boolean;
          nextOffset?: number | null;
        }>({
          method: "sessions.list",
          ...(signal ? { signal } : {}),
          params: pageParams,
        });
        if (inventory && !inventory.accept) {
          unstable = true;
        }
        const pageSessions = Array.isArray(page?.sessions) ? page.sessions : [];
        if (pageSessions.length > pageSize) {
          throw new Error(`sessions.list returned more than the requested ${pageSize}-row page`);
        }
        const pageNextOffset = page?.hasMore === true ? offset + pageSessions.length : undefined;
        if (
          pageNextOffset !== undefined &&
          (pageSessions.length === 0 ||
            !Number.isSafeInteger(page.nextOffset) ||
            page.nextOffset !== pageNextOffset)
        ) {
          throw new Error(
            `sessions.list returned invalid pagination metadata (offset=${offset}, nextOffset=${String(page.nextOffset)})`,
          );
        }
        const lineage = await readPrivateLineageEntries(
          cfg,
          pageSessions.flatMap((row) => (typeof row?.key === "string" && row.key ? [row.key] : [])),
          requesterAgentId,
        );
        for (let index = 0; index < pageSessions.length; index += 1) {
          const entry = pageSessions[index]!;
          const key =
            entry && typeof entry === "object" && typeof entry.key === "string" ? entry.key : "";
          if (!key || key === opts?.excludeSessionKey) {
            continue;
          }
          if (isIncognitoSessionKey(key)) {
            continue;
          }
          if (classifySessionKeyShape(key) === "malformed_agent") {
            continue;
          }
          let resolvedAgentId: string;
          try {
            resolvedAgentId = resolveSessionToolTargetAgentId({
              cfg,
              targetSessionKey: key,
              resolvedAgentId:
                typeof entry.agentId === "string" && entry.agentId ? entry.agentId : undefined,
              requesterAgentId,
            });
          } catch {
            continue;
          }
          const identity = JSON.stringify([resolvedAgentId, key, readStringValue(entry.sessionId)]);
          if (seenSessions.has(identity)) {
            unstable = true;
            continue;
          }
          seenSessions.add(identity);
          const access = visibilityGuard.check({
            key,
            agentId: resolvedAgentId,
            ownerSessionKey:
              typeof (entry as { ownerSessionKey?: unknown }).ownerSessionKey === "string"
                ? (entry as { ownerSessionKey?: string }).ownerSessionKey
                : undefined,
            spawnedBy: readStringValue(entry.spawnedBy),
            parentSessionKey: readStringValue(entry.parentSessionKey),
            childOwnerSessionKeys: entry.childOwnerSessionKeys,
            requesterCreated: entry.sharingRole === "owner",
            chatType: entry.chatType,
          });
          creatorReadRefused ||=
            !access.allowed && access.reasonCode === "creator_read_shared_audience";
          const kind = classifySessionListKind(entry);
          if (
            access.allowed &&
            key !== "unknown" &&
            (key !== "global" || alias === "global") &&
            (!allowedKinds || allowedKinds.has(kind)) &&
            (lineage.get(key)?.privateSession !== true ||
              !(await isPrivateSessionHiddenFromRequester({
                cfg,
                targetKey: key,
                requesterKey: effectiveRequesterKey,
                fallbackAgentId: resolvedAgentId,
                targetEntry: lineage.get(key),
              })))
          ) {
            sessions.push({ entry, agentId: resolvedAgentId, offset: offset + index, kind });
            if (sessions.length === outputLimit) {
              nextOffset =
                index + 1 < pageSessions.length || page?.hasMore === true
                  ? offset + index + 1
                  : undefined;
              break;
            }
          }
        }
        if (sessions.length === outputLimit) {
          break;
        }
        if (pageNextOffset === undefined) {
          nextOffset = undefined;
          break;
        }
        nextOffset = pageNextOffset;
        if (pageIndex + 1 >= SESSIONS_LIST_MAX_SCAN_PAGES + Number(splitFirstPage)) {
          break;
        }
        offset = pageNextOffset;
      }

      const stateVersions = await getSessionStateVersions(
        sessions.map(({ entry, agentId: stateAgentId }) => ({
          sessionKey: entry.key,
          agentId: stateAgentId,
        })),
      );
      const rows: SessionListRow[] = [];
      const historyTargets: Array<{ row: SessionListRow; resolvedKey: string }> = [];
      const titleTargets: Array<{
        source: GatewaySessionListRow;
        row: SessionListRow;
        titleEntry: SessionEntry;
        sessionKey: string;
      }> = [];

      for (const { entry, agentId: resolvedAgentId, kind } of sessions) {
        const key = entry.key;
        const displayKey = resolveDisplaySessionKey({
          key,
          alias,
          mainKey,
        });

        const entryChannel = readStringValue(entry.channel);
        const originChannel = readStringValue(entry.origin?.provider);
        const lastChannel =
          readStringValue(entry.deliveryContext?.channel) ?? readStringValue(entry.lastChannel);
        const derivedChannel = deriveChannel({
          key,
          kind,
          channel: entryChannel ?? originChannel,
          lastChannel,
        });

        const sessionId = readStringValue(entry.sessionId);
        const stateVersion = stateVersions[resolvedAgentId]?.[key];
        const rowLabel = readStringValue(entry.label);
        const group = readStringValue(entry.category);
        const displayName = readStringValue(entry.displayName);
        const derivedTitle = readStringValue(entry.derivedTitle);
        const lastMessagePreview = readStringValue(entry.lastMessagePreview);
        const parentSessionKeyRaw =
          readStringValue(entry.parentSessionKey) ?? readStringValue(entry.spawnedBy);
        const parentSessionKey = parentSessionKeyRaw
          ? visibleReference(parentSessionKeyRaw)
          : undefined;
        const updatedAt = typeof entry.updatedAt === "number" ? entry.updatedAt : undefined;
        const model = readStringValue(entry.model);
        const contextTokens =
          typeof entry.contextTokens === "number" ? entry.contextTokens : undefined;
        const totalTokens = typeof entry.totalTokens === "number" ? entry.totalTokens : undefined;
        const status = Value.Check(SessionRunStatusSchema, entry.status) ? entry.status : undefined;
        const abortedLastRun =
          typeof entry.abortedLastRun === "boolean" ? entry.abortedLastRun : undefined;
        const childSessions = Array.isArray(entry.childSessions)
          ? entry.childSessions.flatMap((value) => {
              const visible = typeof value === "string" ? visibleReference(value, key) : undefined;
              return visible ? [visible] : [];
            })
          : undefined;
        const row: SessionListRow = {
          key: displayKey,
          ...(sessionId ? { sessionId } : {}),
          agentId: resolvedAgentId,
          kind,
          channel: derivedChannel,
          archived: entry.archived === true,
          ...(typeof entry.pinned === "boolean" ? { pinned: entry.pinned } : {}),
          sidebarRoot: entry.sidebarRoot === true,
          ...(typeof entry.hasBoard === "boolean" ? { hasBoard: entry.hasBoard } : {}),
          ...(rowLabel ? { label: rowLabel } : {}),
          ...(entry.createdActor
            ? { createdActor: projectInventoryActor(entry.createdActor) }
            : {}),
          ...(entry.owner ? { owner: { actor: projectInventoryActor(entry.owner.actor) } } : {}),
          ...(entry.worktree
            ? {
                worktree: {
                  id: entry.worktree.id,
                  branch: entry.worktree.branch,
                  repoRoot: entry.worktree.repoRoot,
                },
              }
            : {}),
          ...(entry.repositoryWorkspaceId
            ? { repositoryWorkspaceId: entry.repositoryWorkspaceId }
            : {}),
          ...(entry.repository
            ? {
                repository: {
                  url: entry.repository.url,
                  ref: entry.repository.ref,
                  branch: entry.repository.branch,
                },
              }
            : {}),
          ...(entry.execCwd ? { execCwd: entry.execCwd } : {}),
          ...(entry.spawnedCwd ? { spawnedCwd: entry.spawnedCwd } : {}),
          ...(entry.spawnedWorkspaceDir ? { spawnedWorkspaceDir: entry.spawnedWorkspaceDir } : {}),
          ...(entry.projectId ? { projectId: entry.projectId } : {}),
          ...(entry.workspaceDir ? { workspaceDir: entry.workspaceDir } : {}),
          ...(group ? { group } : {}),
          ...(displayName ? { displayName } : {}),
          ...(derivedTitle ? { derivedTitle } : {}),
          ...(lastMessagePreview ? { lastMessagePreview } : {}),
          ...(parentSessionKey ? { parentSessionKey } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(stateVersion ? { stateVersion } : {}),
          ...(model ? { model } : {}),
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(status ? { status } : {}),
          ...(entry.subagentRunState === "paused"
            ? { subagentRunState: entry.subagentRunState }
            : {}),
          ...sessionToolActivity(entry),
          ...(abortedLastRun !== undefined ? { abortedLastRun } : {}),
          ...(childSessions ? { childSessions } : {}),
        };
        if (
          sessionId &&
          hydrateTranscriptFieldsAfterFiltering &&
          titleTargets.length < SESSIONS_LIST_TRANSCRIPT_FIELD_ROWS
        ) {
          titleTargets.push({
            source: entry,
            row,
            titleEntry: {
              sessionId,
              displayName: row.displayName,
              label: row.label,
              subject: readStringValue((entry as { subject?: unknown }).subject),
              updatedAt: row.updatedAt ?? 0,
            },
            sessionKey: resolveInternalSessionKey({ key, alias }),
          });
        }
        if (messageLimit > 0) {
          const resolvedKey = resolveInternalSessionKey({ key, alias });
          historyTargets.push({ row, resolvedKey });
        }
        rows.push(row);
      }

      const unavailableRows = new Set<SessionListRow>();
      await pMap(
        titleTargets,
        async (target) => {
          const titleRead = prepareSessionTitleRead(target.titleEntry, undefined, {
            includeDerivedTitles: includeDerivedTitles && !target.row.derivedTitle,
            includeLastMessage,
          });
          if (!titleRead) {
            return;
          }
          const fields = titleRead.needsTranscript
            ? await (
                await import("../../gateway/session-list-read-result.js")
              ).readSessionListRowTitleFields(target.source, requireSessionReadOwner)
            : undefined;
          if (fields === null) {
            unavailableRows.add(target.row);
            return;
          }
          const described =
            titleRead.needsTranscript && fields === undefined
              ? await gatewayCall<{ session: GatewaySessionListRow | null }>({
                  method: "sessions.describe",
                  ...(signal ? { signal } : {}),
                  params: {
                    key: target.sessionKey,
                    agentId: target.row.agentId,
                    includeDerivedTitles,
                    includeLastMessage,
                  },
                })
              : undefined;
          if (described && described.session?.sessionId !== target.titleEntry.sessionId) {
            unavailableRows.add(target.row);
            return;
          }
          if (includeDerivedTitles && !target.row.derivedTitle) {
            target.row.derivedTitle =
              titleRead.derivedTitle ??
              readStringValue(described?.session?.derivedTitle) ??
              deriveSessionTitle(target.titleEntry, fields?.firstUserMessage);
          }
          const preview =
            fields?.lastMessagePreview ?? readStringValue(described?.session?.lastMessagePreview);
          if (includeLastMessage && preview) {
            target.row.lastMessagePreview = preview;
          }
        },
        { concurrency: 4, stopOnError: true },
      );

      if (messageLimit > 0 && historyTargets.length > 0) {
        await pMap(
          historyTargets.filter((target) => !unavailableRows.has(target.row)),
          async (target) => {
            const history = await gatewayCall<{ messages: Array<unknown> }>({
              method: "chat.history",
              ...(signal ? { signal } : {}),
              params: {
                sessionKey: target.resolvedKey,
                agentId: target.row.agentId,
                limit: messageLimit,
              },
            });
            const rawMessages = Array.isArray(history?.messages) ? history.messages : [];
            const filtered = stripToolMessages(rawMessages);
            target.row.messages =
              filtered.length > messageLimit ? filtered.slice(-messageLimit) : filtered;
          },
          { concurrency: 4, stopOnError: true },
        );
      }

      const visibilityMetadata = opts?.sessionReadAgentOnly
        ? {
            mode: visibility === "all" ? ("agent" as const) : visibility,
            restricted: true,
            warning:
              "This run can list only its own agent's sessions. Other configured limits still apply.",
          }
        : visibility === "all"
          ? undefined
          : {
              mode: visibility,
              restricted: true,
              warning: `Session visibility is restricted (effective tools.sessions.visibility=${visibility}: ${describeSessionVisibilityScope(visibility, { spawnRestricted: restrictToSpawned })}). Sessions outside that scope are omitted from results and count.${creatorReadRefused ? ` ${renderCreatorReadAudienceRefusal("list")}` : ""}`,
            };

      const finalize = (visible: readonly boolean[]) => {
        signal?.throwIfAborted();
        if (gatewayContext && getInProcessGatewayToolContext() !== gatewayContext) {
          throw new Error("Gateway instance unavailable for sessions.list");
        }
        const retained = rows.flatMap((row, index) =>
          unavailableRows.has(row) || !visible[index]
            ? []
            : [
                {
                  row,
                  offset: sessions[index]!.offset,
                  createdAt: sessions[index]!.entry.createdAt,
                },
              ],
        );
        const retainedRows = retained.map(({ row }) => row);
        let enrichmentOmitted = false;
        const resultFor = (count: number) => ({
          count,
          sessions: retainedRows.slice(0, count),
          hasMore: count < retainedRows.length || nextOffset !== undefined,
          ...(count < retainedRows.length
            ? { nextOffset: retained[count]?.offset }
            : nextOffset !== undefined
              ? { nextOffset }
              : {}),
          limitApplied: outputLimit,
          ...(enrichmentOmitted ? { enrichmentOmitted: true } : {}),
          ...(count < retainedRows.length
            ? { truncationReason: "byte-limit" as const }
            : sessions.length < outputLimit && nextOffset !== undefined
              ? { truncationReason: "scan-limit" as const }
              : {}),
          ...(opts?.sessionLinkBase
            ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
            : {}),
          ...(visibilityMetadata ? { visibility: visibilityMetadata } : {}),
        });
        const fitsText = (text: string) =>
          Buffer.byteLength(text, "utf8") <= SESSIONS_LIST_MAX_RESULT_BYTES;
        const fits = (count: number) => fitsText(JSON.stringify(resultFor(count)));
        let count = retainedRows.length;
        let result = resultFor(count);
        if (
          opts?.compact?.({
            ...result,
            sessions: retained.map(({ row, createdAt }) => ({
              key: row.key,
              label: row.label,
              displayName: row.displayName,
              archived: row.archived,
              updatedAt: row.updatedAt,
              createdAt,
            })),
            listOffset: initialOffset,
            unstable:
              unstable ||
              retainedRows.length !== rows.length ||
              (inventory !== undefined && nextOffset === undefined && !inventory.verify?.()),
            archived,
            fullInventory,
          })
        ) {
          if (nextOffset !== undefined) {
            inventory?.accept?.(nextOffset);
          }
          const page = { ...result, sessions: [], batchInventory: true as const };
          return textResult(JSON.stringify(page), page);
        }
        let text = JSON.stringify(result);
        if (fitsText(text)) {
          return textResult(text, result);
        }
        if (retainedRows.length > 0 && !fits(1)) {
          for (const row of retainedRows) {
            enrichmentOmitted ||=
              row.messages !== undefined ||
              row.derivedTitle !== undefined ||
              row.lastMessagePreview !== undefined;
            delete row.messages;
            delete row.derivedTitle;
            delete row.lastMessagePreview;
          }
          result = resultFor(count);
          text = JSON.stringify(result);
        }
        if (!fitsText(text)) {
          count = largestFittingValue(0, count, fits);
          if (count === 0) {
            throw new Error(
              "Session metadata exceeds the 64 KiB result budget even without previews; use a narrower inventory query",
            );
          }
          result = resultFor(count);
          text = JSON.stringify(result);
        }
        return textResult(text, result);
      };
      if (
        !requireSessionReadOwner &&
        !hydrateTranscriptFieldsAfterFiltering &&
        messageLimit === 0
      ) {
        return finalize(rows.map(() => true));
      }
      const { withCurrentSessionListRows } =
        await import("../../gateway/session-list-read-result.js");
      return await withCurrentSessionListRows(
        sessions.map(({ entry }) => entry),
        finalize,
        requireSessionReadOwner,
      );
    }),
  };
  if (opts?.compact) {
    const readPage = tool.execute;
    tool.execute = async (id, args, signal, ...rest) => {
      let result = await readPage(id, args, signal, ...rest);
      for (;;) {
        const page = asNonArrayRecord(result.details);
        if (page?.batchInventory !== true || typeof page.nextOffset !== "number") {
          return result;
        }
        signal?.throwIfAborted();
        result = await readPage(
          id,
          { ...asNonArrayRecord(args), offset: page.nextOffset },
          signal,
          ...rest,
        );
      }
    };
  }
  return tool;
}
