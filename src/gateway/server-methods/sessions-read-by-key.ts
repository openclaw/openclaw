import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  ErrorCodes,
  errorShape,
  validateSessionsDescribeParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { CHAT_INPUT_RECEIPT_MAX_RUN_IDS } from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { NativeSubagentsSnapshot } from "../../../packages/gateway-protocol/src/schema/native-subagents.js";
import { NonEmptyString } from "../../../packages/gateway-protocol/src/schema/primitives.js";
import { validateNativeSubagentsSnapshot } from "../../../packages/gateway-protocol/src/session-result-validators.js";
import { captureAgentHarnessLifecycleHooks } from "../../agents/harness/registry-lifecycle.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { readSessionEntriesFromStoreInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { readSessionPendingInputReceiptsInWorker } from "../../config/sessions/session-pending-input-receipts.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { projectOperatorModelRead } from "../operator-model-presentation.js";
import { hasOperatorBoundary } from "../operator-role-policy.js";
import { prepareTelegramSessionEntryRead } from "../session-channel-read.js";
import { resolveSessionProfileId } from "../session-identity-projection.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { withReadySessionRows } from "../session-row-prepared-read.js";
import { prepareSessionRowPublication } from "../session-row-presentation.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import {
  authorizeIncognitoSessionTarget,
  createSessionDirectEntryFilter,
  prepareSessionSharing,
} from "../session-sharing.js";
import { readRecentSessionMessagesWithStatsAsync } from "../session-transcript-readers.js";
import { createVisibleActiveSessionRunProjector } from "./session-active-runs.js";
import { prepareSessionPinRead } from "./session-pin-requester.js";
import { requireSessionKey } from "./sessions-shared.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

const SessionInputRunIdsSchema = Type.Array(NonEmptyString, {
  minItems: 1,
  maxItems: CHAT_INPUT_RECEIPT_MAX_RUN_IDS,
  uniqueItems: true,
});

export const sessionByKeyReadHandlers: GatewayRequestHandlers = {
  "sessions.describe": async (options) => {
    const { params, respond, context, client, sessionMutationAuthorization, signal } = options;
    if (!assertValidParams(params, validateSessionsDescribeParams, "sessions.describe", respond)) {
      return;
    }
    const key = requireSessionKey(params.key, respond);
    if (!key) {
      return;
    }
    const projection = requireSessionRowProjection(context);
    const queries = (cfg: Parameters<typeof resolveRequestedSessionAgentId>[0]) => {
      const agent = resolveRequestedSessionAgentId(cfg, key, params.agentId, "read");
      const denied = authorizeIncognitoSessionTarget({
        client: client ?? null,
        sessionKey: key,
        target: null,
      });
      return agent.ok && !denied ? [{ key, agentId: agent.agentId }] : [];
    };
    const pins = prepareSessionPinRead(options);
    const presentationOptions = { ...params, personalPins: await pins.read() };
    const selection = await withReadySessionRows(projection, queries, (read) => {
      pins.assertCurrent?.();
      sessionMutationAuthorization?.assertCurrent();
      const requestedAgent = resolveRequestedSessionAgentId(
        read.state.cfg,
        key,
        params.agentId,
        "read",
      );
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return undefined;
      }
      const query = { key, agentId: requestedAgent.agentId };
      const presentation = prepareSessionRowPublication(
        projection,
        Date.now(),
        read,
      )(
        client,
        createVisibleActiveSessionRunProjector(
          read.state.rowContext.projectedAgentRuns,
          undefined,
          context.resolveGatewayContext,
          read.physicalPaths,
        ),
      ).getPresentation();
      const denied = presentation.authorizeDescription(query);
      if (denied) {
        respond(false, undefined, denied);
        return undefined;
      }
      const record = read.describe(query);
      if (
        !record ||
        (hasOperatorBoundary(client, read.state.policyConfig) &&
          !presentation.sharing.canReadDirectTarget(presentation.target(query)!))
      ) {
        respond(true, { session: null });
        return undefined;
      }
      const recoverWorktree =
        record.materialized.row.worktreeState === undefined &&
        !record.privateSource &&
        Boolean(record.entry.worktree);
      const readCounts = Boolean(
        !params.includeNativeSubagents &&
        client?.authenticatedUserProfile &&
        options.isWebchatConnect(client.connect) &&
        !record.privateSource &&
        !isIncognitoSessionKey(record.key) &&
        (record.entry.participants?.filter(({ identity }) => identity.type === "profile").length ??
          0) >= 2,
      );
      if (recoverWorktree || params.includeNativeSubagents || readCounts) {
        return { record, entry: record.entry, recoverWorktree, readCounts };
      }
      respond(true, { session: presentation.present(record, presentationOptions) });
      return undefined;
    });
    if (!selection) {
      return;
    }
    const { record: selected, entry, recoverWorktree } = selection;
    try {
      if (recoverWorktree) {
        await projection.recoverMissingWorktree(selected, () => {
          signal?.throwIfAborted();
          sessionMutationAuthorization?.assertCurrent();
        });
      }
      const readParams = {
        agentId: selected.agentId,
        sessionKey: selected.key,
        sessionId: selected.entry.sessionId,
        lifecycleRevision: selected.entry.lifecycleRevision,
        storePath: selected.storeTarget.storePath,
      };
      const owners = params.includeNativeSubagents
        ? captureAgentHarnessLifecycleHooks("readNativeSubagents")
        : [];
      let active = true;
      const assertCurrent = () => {
        signal?.throwIfAborted();
        pins.assertCurrent?.();
        sessionMutationAuthorization?.assertCurrent();
        if (!projection.isCurrent(selected)) {
          throw new Error("Session changed while reading session details");
        }
        if (!active || owners.some((owner) => !owner.isCurrent())) {
          throw new Error("Native subagent observation owner changed");
        }
      };
      try {
        assertCurrent();
        const records = selection.readCounts
          ? await readSessionEntriesFromStoreInWorker({
              agentId: selected.agentId,
              storePath: selected.storeTarget.storePath,
              sessionKeys: [selected.key],
              snapshotFields: [],
              includeParticipantRecords: true,
            })
          : undefined;
        const snapshots = await Promise.all(
          owners.map(async (owner) => {
            const observed = await owner.prepare({ ...readParams, assertCurrent });
            assertCurrent();
            if (observed !== undefined && !validateNativeSubagentsSnapshot(observed)) {
              throw new Error("Invalid native subagent observation");
            }
            return (
              observed && {
                coverage: observed.coverage,
                children: observed.children.map((child) => ({
                  id: `${owner.registration.harness.id}:${child.id}`,
                  label: child.label,
                  status: child.status,
                })),
                truncated: observed.truncated,
              }
            );
          }),
        );
        const available = snapshots.filter((observed) => observed !== undefined);
        const children = available.flatMap((observed) => observed.children);
        const nativeSubagents: NativeSubagentsSnapshot | undefined = available.length
          ? {
              coverage: "live",
              children: children.slice(0, 128),
              truncated: children.length > 128 || available.some((observed) => observed.truncated),
            }
          : undefined;
        assertCurrent();
        if (nativeSubagents !== undefined && !validateNativeSubagentsSnapshot(nativeSubagents)) {
          throw new Error("Invalid combined native subagent observation");
        }
        await withReadySessionRows(projection, queries, (read) => {
          assertCurrent();
          sessionMutationAuthorization?.assertCurrent();
          const presentation = prepareSessionRowPublication(
            projection,
            Date.now(),
            read,
          )(
            client,
            createVisibleActiveSessionRunProjector(
              read.state.rowContext.projectedAgentRuns,
              undefined,
              context.resolveGatewayContext,
              read.physicalPaths,
            ),
          ).getPresentation();
          const query = { key, agentId: selected.agentId };
          const denied = presentation.authorizeDescription(query);
          if (denied) {
            respond(false, undefined, denied);
            return;
          }
          const current = read.describe(query, selected);
          if (
            !current ||
            current.entry.sessionId !== entry.sessionId ||
            current.entry.lifecycleRevision !== entry.lifecycleRevision ||
            (hasOperatorBoundary(client, read.state.policyConfig) &&
              !presentation.sharing.canReadDirectTarget(presentation.target(query)!))
          ) {
            respond(true, { session: null });
            return;
          }
          assertCurrent();
          const session = presentation.present(current, presentationOptions);
          const counts = new Map<string, number>();
          const stored = records?.entries[0]?.entry;
          if (session && stored && isSameSessionOccurrence(stored, entry)) {
            const visibleProfiles = new Set(
              [
                session.owner?.actor,
                session.createdActor,
                ...(session.expandedParticipants ?? session.participants ?? []),
              ].flatMap((person) =>
                person?.identity?.type === "profile" ? [person.identity.id] : [],
              ),
            );
            for (const { identity, contributionCount } of records?.participantRecords?.[
              selected.key
            ] ?? []) {
              if (identity.type === "profile" && contributionCount > 0) {
                const id = resolveSessionProfileId(
                  identity.id,
                  read.state.rowContext.userProfileIdentityById,
                );
                if (visibleProfiles.has(id)) {
                  counts.set(id, (counts.get(id) ?? 0) + contributionCount);
                }
              }
            }
          }
          respond(true, {
            session,
            ...(counts.size >= 2 ? { participantMessageCounts: Object.fromEntries(counts) } : {}),
            ...(nativeSubagents === undefined ? {} : { nativeSubagents }),
          });
        });
      } finally {
        active = false;
      }
    } catch {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          params.includeNativeSubagents
            ? "Unable to read native subagents"
            : "Unable to describe session",
        ),
      );
    }
  },
  "sessions.get": async ({
    params,
    respond,
    context,
    client,
    signal,
    sessionMutationAuthorization,
  }) => {
    const p = params;
    const key = requireSessionKey(p.key ?? p.sessionKey, respond);
    if (!key) {
      return;
    }
    const limit = resolveIntegerOption(p.limit, 200, { min: 1 });
    const inputRunIds = p.inputRunIds;
    if (inputRunIds !== undefined && !Value.Check(SessionInputRunIdsSchema, inputRunIds)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid sessions.get params: inputRunIds must contain 1 to ${CHAT_INPUT_RECEIPT_MAX_RUN_IDS} unique nonempty run IDs`,
        ),
      );
      return;
    }
    const empty = { messages: [], ...(inputRunIds ? { inputReceipts: [] } : {}) };

    const projection = requireSessionRowProjection(context);
    const requestedAgent = () =>
      resolveRequestedSessionAgentId(
        context.getRuntimeConfig(),
        key,
        normalizeOptionalString(p.agentId),
        "read",
      );
    const queries = () => {
      const requested = requestedAgent();
      return requested.ok ? [{ key, agentId: requested.agentId }] : [];
    };
    let channelRequest:
      | {
          cfg: ReturnType<typeof context.getRuntimeConfig>;
          policyConfig: ReturnType<typeof context.getRuntimeConfig>;
          profileId: string;
        }
      | undefined;
    const selected = await withReadySessionRows(projection, queries, (read) => {
      sessionMutationAuthorization?.assertCurrent();
      const requested = requestedAgent();
      if (!requested.ok) {
        respond(false, undefined, requested.error);
        return undefined;
      }
      const record = read.describe({ key, agentId: requested.agentId });
      const policyConfig = read.state.policyConfig;
      const boundaryFilter = hasOperatorBoundary(client, policyConfig)
        ? createSessionDirectEntryFilter({
            client,
            cfg: policyConfig,
            membership: record?.membership,
            pluginOwnerId: client?.internal?.pluginRuntimeOwnerId,
          })
        : undefined;
      if (!record?.entry.sessionId) {
        respond(true, empty, undefined);
        return undefined;
      }
      if (boundaryFilter?.(record.key, record.entry) === false) {
        const profileId = client?.authenticatedUserProfile?.profileId;
        // Eligibility only: no transcript is read or returned before the fresh adapter check.
        const sharing = prepareSessionSharing({ client, cfg: policyConfig }, undefined, () => true);
        if (!profileId || sharing.directEntryFilter?.(record.key, record.entry) !== true) {
          respond(true, { messages: [] }, undefined);
          return undefined;
        }
        channelRequest = { cfg: read.state.cfg, policyConfig, profileId };
      }
      return record;
    });
    if (!selected) {
      return;
    }
    let channelRead: Awaited<ReturnType<typeof prepareTelegramSessionEntryRead>> | undefined;
    if (channelRequest) {
      const request = channelRequest;
      const channelSignals = [signal, client?.connectionSignal].filter(
        (item): item is AbortSignal => Boolean(item),
      );
      channelRead = await prepareTelegramSessionEntryRead({
        cfg: request.cfg,
        getConfig: context.getRuntimeConfig,
        profileId: request.profileId,
        key: selected.key,
        entry: selected.entry,
        signal: channelSignals.length ? AbortSignal.any(channelSignals) : undefined,
      });
      sessionMutationAuthorization?.assertCurrent();
      if (
        signal?.aborted ||
        client?.invalidated ||
        client?.connectionSignal?.aborted ||
        client?.authenticatedUserProfile?.profileId !== request.profileId ||
        context.getRuntimeConfig() !== request.cfg ||
        !channelRead(selected.key, selected.entry)
      ) {
        respond(true, { messages: [] }, undefined);
        return;
      }
    }
    const target = {
      agentId: selected.agentId,
      sessionEntry: { sessionId: selected.entry.sessionId },
      sessionId: selected.entry.sessionId,
      sessionKey: selected.key,
      storePath: selected.storeTarget.storePath,
    };
    const limits = {
      maxMessages: limit,
      maxLines: limit * 20 + 20,
      allowResetArchiveFallback: true,
    };
    const messages =
      selected.entry.incognito || isIncognitoSessionKey(selected.key)
        ? (await readRecentSessionMessagesWithStatsAsync(target, limits)).messages
        : await (
            await import("../../config/sessions/session-history-worker-runtime.js")
          ).readSessionHistoryPageInWorker(
            { kind: "recent", params: { target, ...limits } },
            signal,
          );
    const inputReceipts = inputRunIds
      ? await readSessionPendingInputReceiptsInWorker(target, { runIds: inputRunIds })
      : undefined;
    await withReadySessionRows(projection, queries, (read) => {
      sessionMutationAuthorization?.assertCurrent();
      const requested = requestedAgent();
      const current = requested.ok
        ? read.describe({ key, agentId: requested.agentId }, selected)
        : undefined;
      const policyConfig = read.state.policyConfig;
      const boundaryFilter = hasOperatorBoundary(client, policyConfig)
        ? createSessionDirectEntryFilter({
            client,
            cfg: policyConfig,
            membership: current?.membership,
            pluginOwnerId: client?.internal?.pluginRuntimeOwnerId,
          })
        : undefined;
      if (
        !current ||
        current.agentId !== selected.agentId ||
        current.key !== selected.key ||
        current.storeTarget.storePath !== selected.storeTarget.storePath ||
        current.entry.sessionId !== target.sessionId ||
        (boundaryFilter?.(current.key, current.entry) === false &&
          (!channelRequest ||
            !channelRead ||
            signal?.aborted ||
            client?.invalidated ||
            client?.connectionSignal?.aborted ||
            client?.authenticatedUserProfile?.profileId !== channelRequest.profileId ||
            policyConfig !== channelRequest.policyConfig ||
            prepareSessionSharing(
              { client, cfg: policyConfig },
              undefined,
              channelRead,
            ).directEntryFilter?.(current.key, current.entry) !== true))
      ) {
        respond(true, empty, undefined);
        return;
      }
      respond(
        true,
        projectOperatorModelRead(
          { context, client, agentId: current.agentId },
          { messages, ...(inputReceipts ? { inputReceipts } : {}) },
        ),
        undefined,
      );
    });
  },
};
