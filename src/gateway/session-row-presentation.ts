import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import { SESSION_ROWS_DELTA_PREFIX } from "../../packages/gateway-protocol/src/session-row-fields.js";
import { prepareBackgroundProcessActivity } from "../agents/bash-process-observation.js";
import { intersectSessionPermissionModes } from "../agents/session-permission-mode.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { personalSessionPinRank } from "../config/sessions/session-pin-policy.js";
import { resolveProjectedAgentRunModel } from "../infra/agent-run-registry.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { resolveSendPolicy } from "../sessions/send-policy.js";
import { resolveActiveSessionAgentStatus } from "../sessions/session-agent-status.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import { isSessionWorking } from "../shared/session-run-state.js";
import { prepareOperatorModelPresentation } from "./operator-model-presentation.js";
import { serializedJsonArrayBytes } from "./serialized-json.js";
import { gatewayClientSessionCreator } from "./server-methods/gateway-client-identity.js";
import type { VisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import type { GatewayClient } from "./server-methods/types.js";
import { prepareSessionFastModePresentation } from "./session-fast-mode-presentation.js";
import {
  projectSessionParticipant,
  projectSessionProfileInvolvements,
} from "./session-identity-projection.js";
import { retainSessionListBaseMiss } from "./session-list-diagnostics.js";
import type { SessionEntrySelection } from "./session-list-filters.js";
import {
  shareSessionRowFacts,
  sessionRowFactEncodingBytes,
  type SessionListPartitionStore,
  type SessionListView,
} from "./session-list-view-cache.js";
import { presentSessionPin, usesLegacySessionPins } from "./session-pin-compatibility.js";
import {
  resolveRequestedSessionAgentId,
  tryResolveSessionCompatibilityOwnerAgentId,
} from "./session-request-agent.js";
import {
  definedSessionRowFields,
  sessionRowId,
  sameSessionRowFacts,
  sessionRowsRevision,
  type SessionRowGeneration,
} from "./session-row-identity.js";
import {
  projectPreparedSessionRunState,
  toProjectedSessionSharingTarget,
  prepareLinkedSessionEntryFilter,
  prepareSessionRowSharing,
  type SessionRowReadView,
} from "./session-row-prepared-read.js";
import * as records from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import {
  prepareSessionRowPublicationView,
  retainSessionRowView,
  type PublicationView,
  type SessionRowView,
} from "./session-row-publication.js";
import {
  registerSerializedSessionRowArray,
  sessionRowEncodingBytes,
} from "./session-row-serialization.js";
import {
  authorizeIncognitoSessionTarget,
  resolveSessionVisibility,
  type SessionSharingTarget,
} from "./session-sharing-policy.js";
import {
  hasExplicitSessionName,
  isTitlePending,
  resolveBackgroundContinuation,
  resolveExplicitSessionName,
} from "./session-title-state.js";
import {
  matchesSessionArchiveFilter,
  prepareGatewaySessionBackgroundProcessScope,
  resolveSessionChildOwners,
  sidebarChildPlacement,
} from "./session-utils-core.js";
import {
  applyGatewaySessionRowMode,
  projectGatewaySessionActiveRun,
} from "./session-utils-display.js";
import { readSessionRowYieldWait } from "./session-utils-row.js";
import type { GatewaySessionRow, SessionsListResult } from "./session-utils.types.js";

type PersonalPinOrder = ReadonlyMap<string, number> | null;

type PresentationOptions = Readonly<
  Omit<
    records.SnapshotOptions,
    "now" | "active" | "subagentRuns" | "preparedFacts" | "preparedRunState"
  > & {
    includeActivitySummary?: boolean;
    personalPins?: PersonalPinOrder;
    rowMode?: SessionsListParams["rowMode"];
    omitSentinelChildren?: boolean;
    childArchiveFilter?: SessionsListParams["archived"];
  }
>;

const DEFAULT_PRESENTATION_OPTIONS: PresentationOptions = {};

const INACTIVE_RUN = { active: false } as const;
type ActiveRunStates = Map<records.Row["generation"], ReturnType<VisibleActiveSessionRunProjector>>;

const sharedLists = new WeakMap<
  GatewaySessionRow[],
  ReturnType<typeof shareSessionRowFacts> & { rowsRevision: string }
>();

function sharedSessionListBytes(rows: GatewaySessionRow[]) {
  const shared = sharedLists.get(rows);
  return shared
    ? shared.sessions.reduce((bytes, row) => bytes + sessionRowEncodingBytes(row), 0) +
        serializedJsonArrayBytes(shared.sessions)
    : 0;
}

export function shareSidebarSessionRows(
  rows: GatewaySessionRow[],
  ifRowsRevision?: string,
  rowHistory?: SessionRowGeneration[],
): Pick<
  SessionsListResult,
  "sessions" | "sharedFacts" | "rowsRevision" | "rowsUnchanged" | "rowsDelta"
> {
  const rowsRevision = sessionRowsRevision(rows);
  const baseRevision = ifRowsRevision?.startsWith(SESSION_ROWS_DELTA_PREFIX)
    ? ifRowsRevision.slice(SESSION_ROWS_DELTA_PREFIX.length)
    : undefined;
  const revision = baseRevision ?? ifRowsRevision;
  if (revision === rowsRevision) {
    return { sessions: [], rowsRevision, rowsUnchanged: true };
  }
  const previousGeneration =
    baseRevision === undefined
      ? undefined
      : rowHistory?.find((previous) => previous.revision === baseRevision);
  if (baseRevision !== undefined && previousGeneration) {
    const previous = new Map<number, number>();
    previousGeneration.ids.forEach((id, index) => previous.set(id, index));
    const changed: GatewaySessionRow[] = [];
    const order = rows.map(
      (row) =>
        previous.get(sessionRowId(row)) ?? previousGeneration.ids.length + changed.push(row) - 1,
    );
    if (changed.length < rows.length) {
      const delta = shareSessionRowFacts(changed);
      registerSerializedSessionRowArray(delta.sessions);
      return {
        ...delta,
        rowsRevision,
        rowsDelta: { baseRevision, order },
      };
    }
  }
  let shared = sharedLists.get(rows);
  if (!shared) {
    shared = { ...shareSessionRowFacts(rows), rowsRevision };
    registerSerializedSessionRowArray(shared.sessions);
    sharedLists.set(rows, shared);
  }
  if (ifRowsRevision !== undefined) {
    const result = { ...shared };
    retainSessionListBaseMiss(result, previousGeneration ? "all-rows-changed" : "unknown-base");
    return result;
  }
  return shared;
}

export function prepareSessionRowPublication(
  projection: SessionRowProjection,
  now: number,
  read: SessionRowReadView = projection,
  legacyPins = usesLegacySessionPins,
) {
  const view = prepareSessionRowPublicationView(projection);
  let activeRuns: Map<VisibleActiveSessionRunProjector, ActiveRunStates> | undefined;
  let subagentRuns: SessionRowReadView["state"]["rowContext"]["subagentRuns"] | undefined;
  let execution:
    | { revision: object; candidates: ReadonlySet<string>; ancestors: ReadonlySet<string> }
    | undefined;
  const executionAncestors = (candidates: ReadonlySet<string>) => {
    const revision = projection.state.revision;
    if (execution?.revision !== revision || execution.candidates !== candidates) {
      execution = {
        revision,
        candidates,
        ancestors: records.readLinkedAncestorIds(
          projection.readLinkedWorkParents,
          projection
            .selectEntries({ candidateSessionIdsOrKeys: candidates, sortBy: null }, true)
            .filter((row) => isSubagentSessionKey(row.key)),
        ),
      };
    }
    return execution.ancestors;
  };
  return (client?: GatewayClient | null, projectRun?: VisibleActiveSessionRunProjector) => {
    const recipient = prepareSessionRowRecipient(
      read,
      client,
      view,
      legacyPins,
      projection.memberAccess,
    );
    let presentation: ReturnType<typeof prepareProjectedSessionPresentation> | undefined;
    return {
      getAudienceKey: recipient.sharing.getCacheKey,
      displayVariant:
        Number(recipient.omitSharedPins) * 2 +
        Number(recipient.presentFastMode("ultrafast") === true),
      factsRevision: recipient.publicationState?.factsRevision,
      getPresentation() {
        if (subagentRuns?.revision !== recipient.rowContext.subagentRuns.revision) {
          subagentRuns = recipient.rowContext.subagentRuns.atTime(now);
          execution = undefined;
        }
        let runStates = projectRun && activeRuns?.get(projectRun);
        if (projectRun && !runStates) {
          runStates = new Map();
          (activeRuns ??= new Map()).set(projectRun, runStates);
        }
        return (presentation ??= prepareProjectedSessionPresentation(
          read,
          client,
          now,
          projectRun,
          recipient,
          runStates,
          subagentRuns,
          executionAncestors,
        ));
      },
    };
  };
}

function prepareSessionRowRecipient(
  projection: SessionRowReadView,
  client?: GatewayClient | null,
  publication?: PublicationView,
  legacyPins = usesLegacySessionPins,
  memberAccess = projection.memberAccess,
) {
  const { cfg, policyConfig, rowContext } = projection.state;
  return {
    cfg,
    policyConfig,
    rowContext,
    presentFastMode: prepareSessionFastModePresentation(client),
    publicationState: publication?.(),
    sharing: prepareSessionRowSharing(policyConfig, client ?? null),
    memberAccess,
    omitSharedPins: client !== undefined && !legacyPins(client),
  };
}

export function prepareProjectedSessionPresentation(
  projection: SessionRowReadView,
  client?: GatewayClient | null,
  now = Date.now(),
  projectRun?: VisibleActiveSessionRunProjector,
  recipient = prepareSessionRowRecipient(projection, client),
  sharedActiveRuns?: ActiveRunStates,
  subagentRuns = recipient.rowContext.subagentRuns.atTime(now),
  readExecutionAncestors?: (identities: ReadonlySet<string>) => ReadonlySet<string>,
) {
  let activeRuns = sharedActiveRuns;
  const { cfg, policyConfig, rowContext, presentFastMode, publicationState, sharing } = recipient;
  const entryFilter = client === undefined ? undefined : sharing.entryFilter;
  const models =
    client === undefined
      ? undefined
      : prepareOperatorModelPresentation({ cfg, policyConfig, client });
  const publicationRows = publicationState?.rows;
  const readBackgroundActivity = prepareBackgroundProcessActivity();
  const preparedRowContext = { ...rowContext, subagentRuns };
  const runState = (
    key: string,
    source: Pick<records.MaterializedRow["materialized"]["source"], "entry" | "parsedKey">,
    visibleDescendantActivity?: boolean,
  ) =>
    projectPreparedSessionRunState(key, source, now, preparedRowContext, visibleDescendantActivity);
  const active = (
    record: Pick<
      records.MaterializedRow,
      "key" | "entry" | "agentId" | "storeTarget" | "generation"
    >,
  ) => {
    if (!projectRun) {
      return undefined;
    }
    const previous = activeRuns?.get(record.generation);
    if (previous) {
      return previous;
    }
    const state = projectRun({
      storePath: record.storeTarget.storePath,
      requestedKey: record.key,
      canonicalKey: record.key,
      sessionId: record.entry.sessionId,
      agentId: record.agentId,
      defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, record.key),
    });
    (activeRuns ??= new Map()).set(record.generation, state);
    return state;
  };
  const sharingTarget = (row: records.MaterializedRow) =>
    toProjectedSessionSharingTarget(row, row.membership, recipient.memberAccess);
  const target = (query: records.Lookup) => {
    const record = projection.describe(query);
    return record ? sharingTarget(record) : null;
  };
  const profile = gatewayClientSessionCreator(client ?? null);
  const profiles = rowContext.userProfileIdentityById;
  const profileId = profile
    ? projectSessionParticipant({ type: "profile", id: profile.id }, profiles).identity.id
    : undefined;
  const readLinkedEntry = prepareLinkedSessionEntryFilter(
    projection,
    entryFilter,
    sharing.sessionCap === "invited" ? sharing.identity?.id : undefined,
  );
  const canReadLinkedEntry: typeof readLinkedEntry = (key, entry, agentId, storePath) => {
    const owner = agentId ? undefined : resolveRequestedSessionAgentId(cfg, key, undefined, "read");
    return readLinkedEntry(
      key,
      entry,
      agentId ?? (owner?.ok ? owner.agentId : undefined),
      storePath,
    );
  };
  const backgroundParent = (child: records.EntryRow) => {
    const fork = child.entry.forkSource;
    if (!fork || child.privateSource || isIncognitoSessionKey(fork.sessionKey)) {
      return undefined;
    }
    for (const parent of projection.selectEntries({ key: fork.sessionKey })) {
      if (
        parent.agentId !== child.agentId ||
        parent.storeTarget.storePath !== child.storeTarget.storePath
      ) {
        continue;
      }
      const turn = resolveBackgroundContinuation(parent.entry, child.key, child.entry);
      if (
        turn &&
        canReadLinkedEntry(parent.key, parent.entry, parent.agentId, parent.storeTarget.storePath)
      ) {
        return { parent, turn };
      }
    }
    return undefined;
  };
  let executingCandidates: ReadonlySet<string> | undefined;
  const executionCandidates = () =>
    (executingCandidates ??= projectRun?.candidateSessionIdsOrKeys?.());
  const isExecutionCandidate = (row: { key: string; entry: { sessionId: string } }) => {
    const candidates = executionCandidates();
    return !candidates || candidates.has(row.key) || candidates.has(row.entry.sessionId);
  };
  let sidebarAncestors: ReadonlySet<string> | undefined;
  let executionAncestors: ReadonlySet<string> | undefined;
  const mayHaveChildExecution = (
    record: Pick<records.SelectionRow, "key" | "agentId" | "storeTarget">,
  ) => {
    const candidates = executionCandidates();
    if (!projectRun || candidates?.size === 0) {
      return false;
    }
    if (!candidates || !readExecutionAncestors) {
      return true;
    }
    executionAncestors ??= readExecutionAncestors(candidates);
    return executionAncestors.has(records.identity(record));
  };
  const childExecution = (link: {
    key: string;
    entry: { sessionId: string };
    agentId?: string;
    storePath?: string;
  }) => {
    if (!projectRun || !isSubagentSessionKey(link.key) || !isExecutionCandidate(link)) {
      return undefined;
    }
    return projectRun({
      requestedKey: link.key,
      canonicalKey: link.key,
      sessionId: link.entry.sessionId,
      agentId: link.agentId,
      storePath: link.storePath,
      defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, link.key),
    });
  };
  const activeChild = (link: Parameters<typeof childExecution>[0]) =>
    childExecution(link)?.active === true;
  const subagentDescendants = (
    record: Pick<records.SelectionRow, "key" | "agentId" | "storeTarget">,
    hasChildren: boolean,
    publishedLinks?: records.MaterializedRow["materialized"]["source"]["childLinks"],
  ) => {
    const linked = hasChildren
      ? projection.readLinkedSubagentWork(
          { key: record.key, agentId: record.agentId, storePath: record.storeTarget.storePath },
          preparedRowContext,
          now,
          entryFilter ? canReadLinkedEntry : undefined,
          publishedLinks,
          mayHaveChildExecution(record) ? activeChild : undefined,
        )
      : undefined;
    return {
      active:
        linked?.active === true ||
        (!entryFilter &&
          (preparedRowContext.subagentRuns.countActiveDescendantRuns(record.key) > 0 ||
            preparedRowContext.projectedSubagentActivity?.has(record.key) === true)),
      expiresAt: Math.min(
        preparedRowContext.subagentRuns.nextChangeAt(record.key, Boolean(entryFilter)),
        linked?.expiresAt ?? Infinity,
      ),
    };
  };
  const listViewKey = (
    opts: SessionsListParams,
    kind: "rows" | "selection" | "partitions" | "activity-facets",
    personalPins?: PersonalPinOrder,
  ) => {
    const { source: _source, ifRowsRevision: _ifRowsRevision, ...query } = opts;
    if (kind !== "rows") {
      delete query.rowMode;
      delete query.includeDerivedTitles;
      delete query.includeLastMessage;
      delete query.includeActivitySummary;
    }
    if (kind === "partitions") {
      delete query.limit;
      delete query.offset;
    }
    if (kind === "activity-facets") {
      delete query.involvingProfileId;
    }
    return JSON.stringify([
      client === undefined,
      sharing.getCacheKey(),
      personalPins === null ? false : personalPins && [...personalPins.keys()],
      presentFastMode("ultrafast"),
      // oxlint-disable-next-line unicorn/no-array-sort -- Object.entries creates a private array.
      Object.entries(query).sort(([left], [right]) => left.localeCompare(right)),
      ...(kind === "activity-facets" ? [kind] : []),
    ]);
  };
  const listView = (
    opts: SessionsListParams,
    kind: "rows" | "selection" | "activity-facets",
    personalPins?: PersonalPinOrder,
  ): SessionListView => {
    const key = listViewKey(opts, kind, personalPins);
    return publicationState?.lists.get(key) ?? { key, refs: 0, bytes: 0, historyRefs: 0 };
  };
  const viewerFacts: Partial<GatewaySessionRow> = {};
  const viewer = (
    value: SessionSharingTarget,
    rowMode: PresentationOptions["rowMode"],
    unscopedHostRoot: boolean,
  ) => {
    const sharingRole = sharing.roleForTarget(value);
    viewerFacts.visibility = resolveSessionVisibility(value.entry);
    viewerFacts.hiddenFromInvolvingMe =
      profileId && !value.entry.incognito && !isIncognitoSessionKey(value.canonicalKey)
        ? ((rowContext.identityProjection?.involvement ?? projectSessionProfileInvolvements)(
            value.entry,
            profiles,
          ).get(profileId)?.hidden ?? false)
        : undefined;
    viewerFacts.sharingRole = sharingRole;
    const access = sharing.accessForTarget(value);
    viewerFacts.invitedAccess =
      access.invitedAccessCeiling &&
      (access.access === "read" || access.access === "suggest" || access.access === "send")
        ? access.access
        : undefined;
    viewerFacts.invitedPermission =
      viewerFacts.invitedAccess === "send"
        ? intersectSessionPermissionModes(
            sharing.invitedPermission,
            value.entry.permissionMode ?? "full",
          )
        : undefined;
    viewerFacts.sendDisabledReason =
      rowMode === "sidebar" || rowMode === "dashboard"
        ? undefined
        : (sharing.authorizeRun(value, true)?.message ??
          sharing.authorizeTarget(value, sharingRole, true)?.message ??
          (resolveSendPolicy({ cfg, entry: value.entry, sessionKey: value.canonicalKey }) === "deny"
            ? "send blocked by session policy"
            : null));
    viewerFacts.workspaceReadDisabledReason =
      rowMode === "sidebar" || rowMode === "dashboard"
        ? undefined
        : (sharing.authorizeWorkspaceRead(value, unscopedHostRoot)?.message ?? null);
    return viewerFacts;
  };
  const projectModels = (row: GatewaySessionRow, view?: SessionRowView) =>
    models?.session(row, view && (view.modelRows ??= [])) ?? row;
  const optionKeys = new WeakMap<PresentationOptions, string>();
  const optionKey = (options: PresentationOptions) => {
    let key = optionKeys.get(options);
    if (key === undefined) {
      key = JSON.stringify([
        client === undefined,
        presentFastMode("ultrafast"),
        options.includeDerivedTitles,
        options.includeLastMessage,
        options.includeActivitySummary,
        options.rowMode,
        options.omitSentinelChildren,
        options.childArchiveFilter,
      ]);
      optionKeys.set(options, key);
    }
    return key;
  };
  let facts: unknown[] = [];
  let recipientFacts: unknown[] = [];
  const present = (
    record: records.MaterializedRow,
    options: PresentationOptions,
    requireReadable?: "readable",
  ): GatewaySessionRow | null => {
    const readableTarget = requireReadable ? sharingTarget(record) : undefined;
    if (readableTarget && !sharing.canReadTarget(readableTarget)) {
      return null;
    }
    const yieldWait = readSessionRowYieldWait(
      record.materialized,
      readBackgroundActivity(record.materialized.source.backgroundProcessScope),
    );
    const run = active(record);
    const preparedFacts = record.facts?.present();
    const childOwnerSessionKeys = resolveSessionChildOwners({
      key: record.key,
      entry: record.entry,
      parsedKey: record.selection.parsedKey,
      now,
      subagentRuns,
    });
    const fullRow = options.rowMode !== "sidebar" && options.rowMode !== "dashboard";
    const sourceSwarm = fullRow ? record.materialized.row.swarm : undefined;
    const visibility =
      !options.excludedChildKeys && entryFilter
        ? projection.readChildVisibility(
            record,
            sharing.getCacheKey(),
            canReadLinkedEntry,
            (query) => projection.selectEntries(query),
            fullRow,
          )
        : undefined;
    const excludedChildKeys = options.excludedChildKeys ?? visibility?.excludedChildKeys;
    let excludedSwarmKeys = visibility?.excludedSwarmKeys;
    if (options.excludedChildKeys) {
      const excluded = new Set<string>();
      for (const group of sourceSwarm?.groups ?? []) {
        for (const { sessionKey } of group.children ?? []) {
          if (
            excludedChildKeys?.has(sessionKey) ||
            (entryFilter &&
              projection
                .selectEntries({ key: sessionKey })
                .some(
                  (child) =>
                    !canReadLinkedEntry(
                      child.key,
                      child.entry,
                      child.agentId,
                      child.storeTarget.storePath,
                    ),
                ))
          ) {
            excluded.add(sessionKey);
          }
        }
      }
      excludedSwarmKeys = excluded.size ? excluded : undefined;
    }
    let childActivity = projection.readChildActivity(
      record,
      now,
      excludedChildKeys,
      options.excludedChildKeys ? {} : visibility?.revision,
    );
    let temporal = runState(record.key, record.materialized.source);
    if (!temporal.directActive && !childActivity.hasDirectlyWorkingChild) {
      const aggregate = temporal.fields.hasActiveSubagentRun || childActivity.hasActiveSubagentRun;
      const links = record.materialized.source.childLinks;
      const physical = !aggregate && Boolean(links?.length) && mayHaveChildExecution(record);
      if ((entryFilter && aggregate) || physical) {
        const admitted = excludedChildKeys?.size
          ? links?.filter((link) => !excludedChildKeys.has(link.key))
          : links;
        const visible = physical
          ? projection.readLinkedSubagentWork(
              { key: record.key, agentId: record.agentId, storePath: record.storeTarget.storePath },
              preparedRowContext,
              now,
              entryFilter ? canReadLinkedEntry : undefined,
              admitted,
              activeChild,
              true,
            ).active
          : subagentDescendants(record, Boolean(links?.length), admitted).active;
        temporal = runState(record.key, record.materialized.source, visible);
        if (childActivity.hasActiveSubagentRun !== visible) {
          childActivity = { ...childActivity, hasActiveSubagentRun: visible };
        }
      }
    }
    let published = publicationRows?.get(record.materialized);
    if (publicationState) {
      const liveModel = resolveProjectedAgentRunModel({
        agentId: record.agentId,
        sessionId: record.entry.sessionId,
        index: rowContext.projectedAgentRuns,
      });
      facts[0] = record.fallbackModel;
      facts[1] = liveModel?.provider;
      facts[2] = liveModel?.model;
      facts[3] = liveModel === null;
      facts[4] = childOwnerSessionKeys;
      facts[5] = temporal.subagent?.model;
      facts[6] = temporal.subagent?.ownerSessionKey;
      facts[7] = temporal.fields.status;
      facts[8] = temporal.fields.lastRunError;
      facts[9] = temporal.fields.suppressErrorNotice;
      facts[10] = temporal.fields.subagentRunState;
      facts[11] = temporal.fields.hasActiveSubagentRun;
      facts[12] = temporal.fields.startedAt;
      facts[13] = temporal.fields.endedAt;
      facts[14] = temporal.fields.runtimeMs;
      facts[15] = run?.active;
      facts[16] = run?.status;
      facts[17] = preparedFacts;
      facts[18] = isTitlePending(record);
      facts[19] = resolveActiveSessionAgentStatus(record.entry.agentStatus, now);
      facts[20] =
        record.entry.goal?.status === "active" && record.entry.goal.tokenBudget !== undefined
          ? now
          : undefined;
      facts[21] = run?.runIds?.length;
      facts[22] = childActivity.revision;
      facts[23] = yieldWait.background.count;
      facts[24] = yieldWait.background.waiting;
      facts[25] = yieldWait.subagent;
      facts.length = 26;
      if (run?.runIds) {
        for (const id of run.runIds) {
          facts.push(id);
        }
      }
      if (!sameSessionRowFacts(published?.facts, facts)) {
        const previousViews = publicationState.previousViews.get(
          record.materialized.publicationIdentity,
        );
        published = {
          facts,
          views: new Map(),
          previousViews,
          target: readableTarget ?? sharingTarget(record),
        };
        publicationState.rows.set(record.materialized, published);
        publicationState.previousViews.set(
          record.materialized.publicationIdentity,
          new WeakRef(published.views),
        );
        facts = [];
      }
    }
    const views = published?.views;
    const value = published?.target ?? readableTarget ?? sharingTarget(record);
    const recipientView =
      client === undefined
        ? undefined
        : viewer(value, options.rowMode, record.materialized.source.unscopedHostRoot);
    const includeActivitySummary = options.includeActivitySummary !== false && fullRow;
    const canEnsure =
      includeActivitySummary && client !== undefined && preparedFacts?.activitySummary
        ? !authorizeIncognitoSessionTarget({
            client: client ?? null,
            sessionKey: value.canonicalKey,
            target: value,
          }) && !sharing.authorizeTarget(value, recipientView?.sharingRole, true)
        : undefined;
    const signature = views && optionKey(options);
    recipientFacts[0] = recipientView?.visibility;
    recipientFacts[1] = recipientView?.hiddenFromInvolvingMe;
    recipientFacts[2] = recipientView?.sharingRole;
    recipientFacts[3] = recipientView?.sendDisabledReason;
    recipientFacts[4] = canEnsure;
    recipientFacts[5] = visibility
      ? visibility.childKey
      : excludedChildKeys && JSON.stringify([...excludedChildKeys]);
    recipientFacts[6] = visibility
      ? visibility.swarmKey
      : excludedSwarmKeys && JSON.stringify([...excludedSwarmKeys]);
    recipientFacts[7] = recipientView?.workspaceReadDisabledReason;
    const personalPin = options.personalPins
      ? personalSessionPinRank(options.personalPins, record.key, record.entry, now) > 0
      : recipient.omitSharedPins || options.personalPins === null
        ? null
        : undefined;
    recipientFacts[8] = recipientView?.invitedAccess;
    recipientFacts[9] = recipientView?.invitedPermission;
    recipientFacts[10] = personalPin;
    const placement = record.entry.$sidebarParentKey;
    const hideParent = Boolean(
      placement &&
      !projection
        .selectEntries({ key: placement })
        .some(
          (parent) =>
            parent.agentId === record.agentId &&
            (!entryFilter ||
              canReadLinkedEntry(
                parent.key,
                parent.entry,
                parent.agentId,
                parent.storeTarget.storePath,
              )),
        ),
    );
    const movedUnder = (parent: string) =>
      projection
        .readSidebarChildren?.(parent)
        ?.filter(
          (child) =>
            child.agentId === record.agentId &&
            sidebarChildPlacement(child.entry, parent) === true &&
            !excludedChildKeys?.has(child.key) &&
            (options.childArchiveFilter === undefined ||
              matchesSessionArchiveFilter(child.entry, options.childArchiveFilter)) &&
            (!entryFilter ||
              canReadLinkedEntry(
                child.key,
                child.entry,
                child.agentId,
                child.storeTarget.storePath,
              )),
        );
    const movedChildren = options.omitSentinelChildren ? undefined : movedUnder(record.key);
    if (
      !options.omitSentinelChildren &&
      !childActivity.hasActiveSubagentRun &&
      (movedChildren?.length ||
        (record.materialized.source.childLinks?.length &&
          (sidebarAncestors ??= projection.readSidebarMoveAncestors?.() ?? new Set<string>()).has(
            records.identity(record),
          )))
    ) {
      const work = projection.readLinkedSubagentWork(
        { key: record.key, agentId: record.agentId, storePath: record.storeTarget.storePath },
        preparedRowContext,
        now,
        entryFilter ? canReadLinkedEntry : undefined,
        undefined,
        activeChild,
        false,
        (key) =>
          (key === record.key ? movedChildren : movedUnder(key))
            ?.filter((row) => row.entry.archivedAt === undefined)
            .map((row) => ({
              key: row.key,
              entry: row.entry,
              agentId: row.agentId,
              storePath: row.storeTarget.storePath,
            })),
      );
      if (work.active) {
        childActivity = { ...childActivity, hasActiveSubagentRun: true };
      }
    }
    recipientFacts[11] = childActivity.hasActiveSubagentRun;
    let backgroundRunId: string | undefined;
    let backgroundChatKey: string | undefined;
    if (record.entry.$backgroundTurn && !record.privateSource) {
      const visited = new Set([record.key]);
      let source: records.EntryRow = record;
      while (source.entry.$backgroundTurn) {
        const link = source.entry.$backgroundTurn;
        if (
          link.sourceId !== source.entry.sessionId ||
          visited.has(link.key) ||
          isIncognitoSessionKey(link.key)
        ) {
          break;
        }
        const copy = projection
          .selectEntries({ key: link.key })
          .find(
            (candidate) =>
              candidate.agentId === record.agentId &&
              candidate.storeTarget.storePath === record.storeTarget.storePath &&
              isSameSessionOccurrence(link, candidate.entry),
          );
        if (source === record && (copy || link.status === undefined)) {
          backgroundRunId = link.runId;
        }
        if (
          !copy ||
          (copy.entry.archivedAt !== undefined) !== (record.entry.archivedAt !== undefined) ||
          !canReadLinkedEntry(copy.key, copy.entry, copy.agentId, copy.storeTarget.storePath)
        ) {
          break;
        }
        backgroundChatKey = copy.key;
        visited.add(copy.key);
        source = copy;
      }
    }
    const incoming = backgroundParent(record);
    const continuation = incoming?.turn;
    const useParentTitle = incoming && !hasExplicitSessionName(record.entry);
    let parentTitle: string | undefined;
    let firstRequest: string | undefined;
    if (useParentTitle) {
      let link: ReturnType<typeof backgroundParent> = incoming;
      const visited = new Set([record.key]);
      while (link && !visited.has(link.parent.key)) {
        parentTitle = resolveExplicitSessionName(link.parent.entry);
        if (parentTitle) {
          break;
        }
        firstRequest = link.turn.request ?? firstRequest;
        visited.add(link.parent.key);
        link = backgroundParent(link.parent);
      }
    }
    const movedRunId = continuation?.status === undefined ? continuation?.runId : undefined;
    const added = movedChildren?.map((child) => child.key);
    const removed = options.omitSentinelChildren
      ? undefined
      : record.materialized.source.childLinks
          ?.filter(
            (child) =>
              sidebarChildPlacement(child.entry, record.key) === false &&
              !excludedChildKeys?.has(child.key) &&
              (options.childArchiveFilter === undefined ||
                matchesSessionArchiveFilter(child.entry, options.childArchiveFilter)),
          )
          .map((child) => child.key);
    const moves =
      added?.length || removed?.length ? { added: added ?? [], removed: removed ?? [] } : undefined;
    recipientFacts[12] = hideParent;
    recipientFacts[13] = moves && JSON.stringify(moves);
    recipientFacts[14] = movedRunId;
    recipientFacts[15] = backgroundRunId;
    recipientFacts[16] = continuation?.runId;
    recipientFacts[17] = continuation?.afterEntryId;
    recipientFacts[18] = continuation?.request;
    recipientFacts[19] = continuation?.status;
    recipientFacts[20] = backgroundChatKey;
    recipientFacts[21] = parentTitle;
    recipientFacts[22] = firstRequest;
    recipientFacts.length = 23;
    const variants = signature === undefined ? undefined : views?.get(signature);
    const current = variants?.find((cached) => sameSessionRowFacts(cached.facts, recipientFacts));
    if (current) {
      return projectModels(current.row, current);
    }
    const previous =
      signature === undefined
        ? undefined
        : published?.previousViews
            ?.deref()
            ?.get(signature)
            ?.find((cached) => sameSessionRowFacts(cached.facts, recipientFacts));
    const row = projection.present(record, {
      ...options,
      now,
      subagentRuns,
      active: run?.active,
      excludedChildKeys,
      childActivity,
      preparedFacts,
      preparedRunState: temporal,
      yieldWait,
    });
    if (backgroundRunId) {
      row.backgroundRunId = backgroundRunId;
      row.backgroundChatKey = backgroundChatKey;
    }
    if (continuation) {
      if (useParentTitle) {
        row.displayName = parentTitle;
        row.derivedTitle = parentTitle ? undefined : firstRequest;
      }
      row.workflowContinuation = true;
      row.backgroundAfterEntryId = continuation.afterEntryId;
      row.backgroundRequest = continuation.request;
      row.backgroundStatus = movedRunId ? "running" : continuation.status;
      if (movedRunId) {
        row.movedRunId = movedRunId;
      }
    }
    if (hideParent) {
      delete row.sidebarParentKey;
      row.sidebarParentHidden = true;
    }
    if (moves) {
      row.sidebarMoves = moves;
    }
    presentSessionPin(row, personalPin);
    row.childOwnerSessionKeys = [...childOwnerSessionKeys];
    row.fastMode = presentFastMode(row.fastMode);
    row.effectiveFastMode = presentFastMode(row.effectiveFastMode);
    if (sourceSwarm && excludedSwarmKeys) {
      row.swarm = { ...sourceSwarm, groups: [] };
      for (const group of sourceSwarm.groups) {
        row.swarm.groups.push({
          ...group,
          children: group.children?.filter(({ sessionKey }) => !excludedSwarmKeys?.has(sessionKey)),
        });
      }
    }
    if (run) {
      Object.assign(
        row,
        projectGatewaySessionActiveRun(run, row.status),
        run.runIds === undefined ? {} : { activeRunIds: run.runIds },
      );
    }
    if (!includeActivitySummary) {
      row.activitySummary = undefined;
    }
    if (recipientView) {
      Object.assign(row, recipientView);
      if (row.activitySummary) {
        row.activitySummary = { ...row.activitySummary, canEnsure: canEnsure === true };
      }
    }
    applyGatewaySessionRowMode(row, options.rowMode);
    if (options.omitSentinelChildren) {
      row.childSessions = undefined;
      row.hasActiveSubagentRun = undefined;
    }
    if (
      row.childSessions?.length &&
      options.childArchiveFilter !== undefined &&
      options.childArchiveFilter !== "all"
    ) {
      let excluded: Set<string> | undefined;
      for (const { key: childKey, entry } of record.materialized.source.childLinks ?? []) {
        if (!matchesSessionArchiveFilter(entry, options.childArchiveFilter)) {
          (excluded ??= new Set()).add(childKey);
        }
      }
      if (excluded) {
        row.childSessions = row.childSessions.filter((childKey) => !excluded.has(childKey));
      }
    }
    if (views && signature !== undefined) {
      const snapshot = definedSessionRowFields(row, { previous: previous?.row });
      const view = { facts: recipientFacts, row: snapshot };
      retainSessionRowView(views, signature, view);
      recipientFacts = [];
      return projectModels(snapshot, view);
    }
    return projectModels(row);
  };
  return {
    rowContext: preparedRowContext,
    subagentDescendants,
    active,
    working(record: Parameters<typeof active>[0]) {
      return isSessionWorking({
        hasActiveRun: active(record)?.active,
        waitingForBackgroundProcess: readBackgroundActivity(
          prepareGatewaySessionBackgroundProcessScope({ cfg, ...record }),
        ).waiting,
      });
    },
    workingCandidateSessionIdsOrKeys() {
      const candidates = executionCandidates();
      const waiting = readBackgroundActivity.candidateSessionIdsOrKeys();
      return candidates && (waiting.size ? new Set([...candidates, ...waiting]) : candidates);
    },
    activeCandidate(record: Parameters<typeof active>[0]) {
      return isExecutionCandidate(record) ? active(record) : INACTIVE_RUN;
    },
    sharing,
    target,
    canReadLinkedEntry: entryFilter ? canReadLinkedEntry : undefined,
    present(
      captured: records.MaterializedRow,
      options = DEFAULT_PRESENTATION_OPTIONS,
      requireReadable?: "readable",
    ) {
      const record = projection.describe(
        { agentId: captured.agentId, key: captured.key, storePath: captured.storeTarget.storePath },
        captured,
      );
      return record ? present(record, options, requireReadable) : null;
    },
    select(
      opts: SessionsListParams,
      select: (retained?: SessionListPartitionStore, invited?: boolean) => SessionEntrySelection,
      personalPins?: PersonalPinOrder,
      activityFacetRevision?: object,
      partitionsAvailable?: boolean,
    ) {
      if (
        (opts.search && !opts.searchTitlesOnly) ||
        opts.spawnedBy ||
        opts.activeOnly ||
        opts.activityPulseBoundaries
      ) {
        return select();
      }
      const view = listView(opts, "selection", personalPins);
      if (
        view.selectedAt !== undefined &&
        (now < view.selectedAt || now > (view.activityExpiresAt ?? Infinity))
      ) {
        view.selection = undefined;
      }
      const rosterFactsRevision = opts.includeAgentActivity
        ? publicationState?.factsRevision
        : undefined;
      if (
        !view.selection ||
        view.activityFacetRevision !== activityFacetRevision ||
        view.rosterFactsRevision !== rosterFactsRevision
      ) {
        view.selection = undefined;
        view.invited = entryFilter !== undefined && sharing.sessionCap === "invited";
        const sharedPartitions =
          partitionsAvailable &&
          !opts.search &&
          !activityFacetRevision &&
          !opts.includeOwnerSessionCounts &&
          publicationState !== undefined;
        const partitionView = sharedPartitions
          ? publicationState.lists.partitionOwner(
              view,
              listViewKey(opts, "partitions", personalPins),
            )
          : activityFacetRevision
            ? listView(opts, "activity-facets", personalPins)
            : view;
        const partitionsAt = sharedPartitions
          ? partitionView.partitionsAt
          : partitionView.selectedAt;
        if (partitionsAt !== undefined && now < partitionsAt) {
          partitionView.partitions = undefined;
        }
        if (sharedPartitions) {
          partitionView.partitionsAt = now;
        } else {
          partitionView.selectedAt = now;
        }
        view.selectedAt = now;
        try {
          const { entries, ownerSessionProfiles, ...facets } = select(
            publicationState?.lists.partitions(partitionView),
            view.invited,
          );
          Object.freeze(entries);
          view.selection = Object.freeze({
            ...freezeTrustedJsonSnapshot(facets),
            ownerSessionProfiles,
            entries,
          });
          view.rosterFactsRevision = rosterFactsRevision;
          view.activityFacetRevision = activityFacetRevision;
          view.activityExpiresAt = view.selection.activityExpiresAt;
        } finally {
          if (partitionView !== view) {
            publicationState?.lists.update(partitionView);
          }
          publicationState?.lists.update(view);
        }
      }
      return view.selection;
    },
    list(rows: GatewaySessionRow[], opts: SessionsListParams, personalPins?: PersonalPinOrder) {
      const view = listView(opts, "rows", personalPins);
      const conditional = opts.rowMode === "sidebar" || opts.ifRowsRevision !== undefined;
      const previous = view.rows;
      const unchanged =
        previous?.length === rows.length && rows.every((row, index) => row === previous[index])
          ? previous
          : undefined;
      const current = unchanged ?? rows;
      const bootstrap = opts.rowMode === "sidebar" && opts.ifRowsRevision === undefined;
      const full = bootstrap ? shareSidebarSessionRows(current) : undefined;
      const encodePlain = !conditional && serializedJsonArrayBytes(current) === 0;
      if (encodePlain) {
        registerSerializedSessionRowArray(current);
      }
      const replace = !unchanged || encodePlain || (conditional && !view.conditional);
      if (replace) {
        Object.freeze(current);
        publicationState?.lists.setRows(
          view,
          current,
          conditional,
          sharedSessionListBytes(current),
          sessionRowFactEncodingBytes,
        );
      }
      const wireRows: ReturnType<typeof shareSidebarSessionRows> =
        full ??
        (conditional
          ? shareSidebarSessionRows(current, opts.ifRowsRevision, view.rowHistory)
          : { sessions: current });
      if (
        conditional &&
        wireRows.sessions.length > 0 &&
        publicationState &&
        (!view.sharedEncodingBytes || (!full && wireRows.rowsDelta))
      ) {
        publicationState.lists.accountSharedRows(
          view,
          current,
          sessionRowFactEncodingBytes,
          sharedSessionListBytes(current),
        );
      }
      return { sessions: current, rowHistory: view.rowHistory, wireRows };
    },
    snapshot(query: records.Lookup, options = DEFAULT_PRESENTATION_OPTIONS) {
      const record = projection.describe(query);
      return record
        ? { row: present(record, options), record, lifecycleRunId: record.entry.lifecycleRunId }
        : { row: null, record };
    },
    authorizeDescription(query: records.Lookup) {
      return authorizeIncognitoSessionTarget({
        client: client ?? null,
        sessionKey: query.key,
        target: isIncognitoSessionKey(query.key) ? null : target(query),
      });
    },
  };
}
