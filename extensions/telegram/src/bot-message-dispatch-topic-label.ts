import { resolveAgentDir } from "openclaw/plugin-sdk/agent-runtime";
import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import {
  generateConversationLabel as generateTopicLabel,
  planConversationLabelUpdate,
  buildConversationLabelReassessmentPrompt,
  readConversationLabelRefinementSource,
  readConversationLabelResetState,
} from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { createSubsystemLogger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  getSessionEntryByIdAsync,
  prepareSessionEntryLabelClaim,
  prepareSessionEntryPatch,
} from "openclaw/plugin-sdk/session-store-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveAutoTopicLabelConfig } from "./auto-topic-label-config.js";
import type { resolveDispatchTelegramContext } from "./bot-message-dispatch-context.js";
import type { createFreshTelegramSessionEntryLoader } from "./bot-message-dispatch-session.js";
import type { DispatchTelegramMessageParams } from "./bot-message-dispatch.types.js";
import { getTelegramTextParts } from "./bot/helpers.js";
import { getTopicLabelMetadata, updateTopicNameIfRevision } from "./topic-name-cache.js";

const topicLabelQueue = new KeyedAsyncQueue();
const topicLabelLogger = createSubsystemLogger("telegram/topic-label");

type TopicLabelSchedulerParams = Pick<
  DispatchTelegramMessageParams,
  "cfg" | "bot" | "telegramCfg" | "turnAdoptionLifecycle"
> & {
  dispatchContext: Awaited<ReturnType<typeof resolveDispatchTelegramContext>>;
  loadFreshSessionEntry: ReturnType<typeof createFreshTelegramSessionEntryLoader>;
  isDmTopic: boolean;
  isRoomEvent: boolean;
  isDispatchSuperseded: () => boolean;
  topicNameScope?: string;
  topicSessionBeforeDispatch?: string;
  topicRevisionBeforeDispatch?: string;
  topicEstablishedBeforeDispatch: boolean;
};

type ApprovedTopicInput = {
  sessionKey: string;
  sessionId: string;
  text: string;
  sourceTextUnchanged?: boolean;
};
/** Queue only text approved and committed by the channel transcript recorder. */
export function createDmTopicLabelScheduler(params: TopicLabelSchedulerParams) {
  const {
    cfg,
    bot,
    telegramCfg,
    turnAdoptionLifecycle,
    dispatchContext,
    loadFreshSessionEntry,
    isDmTopic,
    isRoomEvent,
    isDispatchSuperseded,
    topicNameScope,
    topicSessionBeforeDispatch,
    topicRevisionBeforeDispatch,
    topicEstablishedBeforeDispatch,
  } = params;
  const scheduleDmTopicLabel = async (input: ApprovedTopicInput) => {
    const sessionKey = dispatchContext.ctxPayload.SessionKey;
    if (!isDmTopic || !sessionKey || !topicNameScope || isRoomEvent) {
      return;
    }
    if (input.sessionKey !== sessionKey) {
      return;
    }
    const { CommandSource } = dispatchContext.ctxPayload;
    const userMessage = truncateUtf16Safe(input.text.trim(), 500);
    const messageIds = dispatchContext.ctxPayload.MessageSids;
    const bufferedMessages = dispatchContext.bufferedMessages;
    const boundaries =
      input.sourceTextUnchanged &&
      messageIds &&
      bufferedMessages &&
      bufferedMessages.length === messageIds.length &&
      bufferedMessages.every((message, index) => String(message.message_id) === messageIds[index])
        ? bufferedMessages.map((message) => getTelegramTextParts(message).text)
        : undefined;
    const approvedMessages =
      boundaries && boundaries.length > 1 && boundaries.join("\n").trim() === input.text.trim()
        ? boundaries
        : undefined;
    const autoTopicConfig = resolveAutoTopicLabelConfig(
      dispatchContext.groupConfig && "autoTopicLabel" in dispatchContext.groupConfig
        ? dispatchContext.groupConfig.autoTopicLabel
        : undefined,
      telegramCfg.autoTopicLabel,
    );
    if (!autoTopicConfig || !userMessage.trim()) {
      return;
    }
    loadFreshSessionEntry.clear();
    const snapshot = await loadFreshSessionEntry(dispatchContext.route.agentId, sessionKey);
    if (
      !snapshot.entry?.sessionId ||
      snapshot.entry.sessionId !== input.sessionId ||
      (topicSessionBeforeDispatch &&
        (snapshot.entry.sessionId !== topicSessionBeforeDispatch ||
          snapshot.entry.lifecycleRevision !== topicRevisionBeforeDispatch))
    ) {
      return;
    }
    const topicThreadId = dispatchContext.threadSpec.id!;
    const metadata = await getTopicLabelMetadata(
      dispatchContext.chatId,
      topicThreadId,
      topicNameScope,
    );
    // Only Telegram's creation provenance can identify an arbitrary implicit name.
    // A session label is a deliberate name and must always win.
    const implicitName =
      metadata?.isNameImplicit && !snapshot.entry.label?.trim() ? metadata.name : undefined;
    // Older caches kept native edits without marking them explicit. On an established
    // topic, "New Chat" alone cannot distinguish a placeholder from a manual name.
    const isPlaceholder = (name: string | undefined) =>
      !name?.trim() ||
      name === "New Thread" ||
      (name === "New Chat" && !topicEstablishedBeforeDispatch) ||
      name === implicitName;
    const currentName = snapshot.entry.label?.trim()
      ? snapshot.entry.label
      : metadata?.isNameExplicit
        ? metadata.name
        : [
            metadata?.name,
            dispatchContext.ctxPayload.ThreadLabel,
            snapshot.entry.topicName,
            snapshot.entry.displayName,
          ].find((name) => !isPlaceholder(name));
    const sessionId = snapshot.entry.sessionId;
    const cacheState = metadata?.labelState;
    const cacheMatchesSession =
      cacheState?.sessionId === sessionId &&
      cacheState.lifecycleRevision === snapshot.entry.lifecycleRevision;
    const resetState =
      !CommandSource && currentName && !cacheMatchesSession
        ? await readConversationLabelResetState(
            {
              agentId: dispatchContext.route.agentId,
              storePath: snapshot.storePath,
              sessionKey,
              sessionId,
              lifecycleRevision: snapshot.entry.lifecycleRevision,
            },
            () => turnAdoptionLifecycle?.abortSignal?.throwIfAborted(),
          )
        : undefined;
    const priorState = cacheMatchesSession ? cacheState : (resetState ?? cacheState);
    const plan = planConversationLabelUpdate({
      state: priorState,
      currentName,
      sessionId,
      lifecycleRevision: snapshot.entry.lifecycleRevision,
      userMessage,
      // A committed unchanged aggregate may retain only independently verified boundaries.
      userMessages: approvedMessages,
      isControlCommand: Boolean(CommandSource),
      messageId:
        dispatchContext.ctxPayload.MessageSids?.at(-1) ??
        String(dispatchContext.ctxPayload.MessageSid ?? dispatchContext.msg.message_id),
      messageCount: approvedMessages?.length,
    });
    if (!plan) {
      return;
    }
    let expectedRevision = metadata?.nameRevision ?? null;
    if (!metadata && currentName) {
      if (
        !(await updateTopicNameIfRevision(
          dispatchContext.chatId,
          topicThreadId,
          { name: currentName },
          topicNameScope,
          null,
        ))
      ) {
        return;
      }
      expectedRevision = 1;
    }
    if (plan.kind === "observe" || plan.kind === "refine") {
      if (
        !(await updateTopicNameIfRevision(
          dispatchContext.chatId,
          topicThreadId,
          { labelState: plan.state },
          topicNameScope,
          expectedRevision,
        ))
      ) {
        return;
      }
    }
    if (plan.kind === "observe") {
      return;
    }
    const before = await getTopicLabelMetadata(
      dispatchContext.chatId,
      topicThreadId,
      topicNameScope,
    );
    if ((before?.nameRevision ?? null) !== expectedRevision) {
      return;
    }
    const previousSessionLabel = snapshot.entry.label;
    const previousSessionDisplayName = snapshot.entry.displayName;
    const previousSessionTopicName = snapshot.entry.topicName;
    const lifecycleRevision = snapshot.entry.lifecycleRevision;
    // Initial session setup may fill empty presentation fields with a channel placeholder.
    // This bookkeeping is not a manual rename, but real names must still fence stale work.
    const sameTitleField = (previousName: string | undefined, nextName: string | undefined) =>
      previousName === nextName ||
      (plan.kind === "initial" && isPlaceholder(previousName) && isPlaceholder(nextName));
    try {
      const namingSource =
        plan.kind === "refine"
          ? await readConversationLabelRefinementSource(
              {
                agentId: dispatchContext.route.agentId,
                sessionId,
                sessionKey,
                storePath: snapshot.storePath,
              },
              userMessage,
              [],
              plan.state,
            )
          : userMessage;
      let label = await generateTopicLabel({
        userMessage: namingSource,
        prompt: currentName
          ? buildConversationLabelReassessmentPrompt(currentName, autoTopicConfig.prompt)
          : autoTopicConfig.prompt,
        maxLength: Math.max(128, currentName?.length ?? 0),
        cfg,
        agentId: dispatchContext.route.agentId,
        agentDir: resolveAgentDir(cfg, dispatchContext.route.agentId),
      });
      if (!label) {
        return;
      }
      // A single coalesced opening can already contain six follow-up messages.
      if (plan.kind === "initial" && plan.state.remainingMessages === 0) {
        const source = await readConversationLabelRefinementSource(
          {
            agentId: dispatchContext.route.agentId,
            sessionId,
            sessionKey,
            storePath: snapshot.storePath,
          },
          userMessage,
          [],
          plan.state,
        ).catch((error: unknown) => {
          logVerbose(`auto-topic-label: transcript read failed: ${String(error)}`);
          return userMessage;
        });
        label =
          (await generateTopicLabel({
            userMessage: source,
            prompt: buildConversationLabelReassessmentPrompt(label, autoTopicConfig.prompt),
            maxLength: Math.max(128, label.length),
            cfg,
            agentId: dispatchContext.route.agentId,
            agentDir: resolveAgentDir(cfg, dispatchContext.route.agentId),
          }).catch((error: unknown) => {
            logVerbose(`auto-topic-label: refinement failed: ${String(error)}`);
            return null;
          })) ?? label;
      }
      const observed = await getTopicLabelMetadata(
        dispatchContext.chatId,
        topicThreadId,
        topicNameScope,
      );
      loadFreshSessionEntry.clear();
      const current = await loadFreshSessionEntry(dispatchContext.route.agentId, sessionKey);
      if (
        isDispatchSuperseded() ||
        observed?.nameRevision !== before?.nameRevision ||
        current.entry?.sessionId !== sessionId ||
        current.entry.lifecycleRevision !== lifecycleRevision ||
        previousSessionLabel !== current.entry.label ||
        !sameTitleField(previousSessionDisplayName, current.entry.displayName) ||
        !sameTitleField(previousSessionTopicName, current.entry.topicName)
      ) {
        logVerbose("auto-topic-label: stale naming result skipped");
        return;
      }
      // Generated presentation names must not become explicit labels that shadow later topic edits.
      const shouldClaim =
        Boolean(previousSessionLabel?.trim()) &&
        (previousSessionLabel === currentName ||
          (plan.kind === "initial" && isPlaceholder(previousSessionLabel)));
      const prepare = (
        entry: Parameters<Parameters<typeof prepareSessionEntryPatch>[0]["prepare"]>[0],
      ) => {
        if (
          entry.sessionId !== sessionId ||
          entry.lifecycleRevision !== lifecycleRevision ||
          previousSessionLabel !== entry.label ||
          !sameTitleField(previousSessionDisplayName, entry.displayName) ||
          (!sameTitleField(previousSessionTopicName, entry.topicName) && entry.topicName !== label)
        ) {
          return null;
        }
        return {
          topicName: label,
          ...(shouldClaim ? { label } : {}),
          ...(entry.displayName === currentName ||
          (plan.kind === "initial" && isPlaceholder(entry.displayName))
            ? { displayName: label }
            : {}),
        };
      };
      const authority = {
        kind: "host",
        assertCurrent() {
          turnAdoptionLifecycle?.abortSignal?.throwIfAborted();
        },
      } as const;
      const patched = shouldClaim
        ? await prepareSessionEntryLabelClaim({
            agentId: dispatchContext.route.agentId,
            storePath: snapshot.storePath,
            sessionKey,
            label,
            prepare,
            authority,
          })
        : await prepareSessionEntryPatch({
            agentId: dispatchContext.route.agentId,
            storePath: snapshot.storePath,
            sessionKey,
            prepare,
            preserveActivity: true,
            requireWriteSuccess: true,
            authority,
          });
      if (!patched) {
        logVerbose("auto-topic-label: session title changed or label is already in use");
        return;
      }
      const expectedDisplayName =
        current.entry.displayName === currentName ||
        (plan.kind === "initial" && isPlaceholder(current.entry.displayName))
          ? label
          : current.entry.displayName;
      // A reset can inherit a provisional title. Restore only the exact fields we
      // wrote on the same physical session, guarded by the revision we observed.
      const undoProvisionalTitle = async (observedRevision: string | undefined) => {
        const restore = (
          entry: Parameters<Parameters<typeof prepareSessionEntryPatch>[0]["prepare"]>[0],
        ) => {
          if (
            entry.sessionId !== sessionId ||
            entry.lifecycleRevision !== observedRevision ||
            entry.topicName !== label ||
            entry.displayName !== expectedDisplayName ||
            (shouldClaim ? entry.label !== label : previousSessionLabel !== entry.label)
          ) {
            return null;
          }
          return {
            label: previousSessionLabel,
            displayName: previousSessionDisplayName,
            topicName: previousSessionTopicName,
          };
        };
        const restoreScope = {
          agentId: dispatchContext.route.agentId,
          storePath: snapshot.storePath,
          sessionKey,
          authority,
          prepare: restore,
        };
        const restored =
          shouldClaim && previousSessionLabel
            ? await prepareSessionEntryLabelClaim({
                ...restoreScope,
                label: previousSessionLabel,
              })
            : await prepareSessionEntryPatch({
                ...restoreScope,
                preserveActivity: true,
                requireWriteSuccess: true,
              });
        if (!restored) {
          topicLabelLogger.warn(
            "Telegram topic rename failed and the previous session title could not be restored; inspect the session title before retrying",
          );
        }
      };
      const committed = await getSessionEntryByIdAsync({
        agentId: dispatchContext.route.agentId,
        storePath: snapshot.storePath,
        sessionId,
      });
      const beforeEdit = await getTopicLabelMetadata(
        dispatchContext.chatId,
        topicThreadId,
        topicNameScope,
      );
      if (
        isDispatchSuperseded() ||
        committed?.sessionKey !== sessionKey ||
        committed.entry.sessionId !== sessionId ||
        committed.entry.lifecycleRevision !== lifecycleRevision ||
        committed.entry.topicName !== label ||
        committed.entry.displayName !== expectedDisplayName ||
        (shouldClaim
          ? committed.entry.label !== label
          : previousSessionLabel !== committed.entry.label) ||
        beforeEdit?.nameRevision !== before?.nameRevision
      ) {
        if (
          committed?.sessionKey === sessionKey &&
          committed.entry.sessionId === sessionId &&
          committed.entry.lifecycleRevision !== lifecycleRevision &&
          beforeEdit?.nameRevision === before?.nameRevision
        ) {
          await undoProvisionalTitle(committed.entry.lifecycleRevision);
        }
        logVerbose("auto-topic-label: session or topic changed before Telegram edit");
        return;
      }
      turnAdoptionLifecycle?.abortSignal?.throwIfAborted();
      if (label !== currentName) {
        try {
          await bot.api.editForumTopic(dispatchContext.chatId, topicThreadId, { name: label });
        } catch (error) {
          const [afterFailure, failedSession] = await Promise.all([
            getTopicLabelMetadata(dispatchContext.chatId, topicThreadId, topicNameScope),
            getSessionEntryByIdAsync({
              agentId: dispatchContext.route.agentId,
              storePath: snapshot.storePath,
              sessionId,
            }),
          ]);
          if (
            afterFailure?.nameRevision === before?.nameRevision &&
            failedSession?.sessionKey === sessionKey &&
            failedSession.entry.sessionId === sessionId
          ) {
            await undoProvisionalTitle(failedSession.entry.lifecycleRevision);
          }
          throw error;
        }
      }
      const afterEdit = await getTopicLabelMetadata(
        dispatchContext.chatId,
        topicThreadId,
        topicNameScope,
      );
      if (afterEdit?.nameRevision !== before?.nameRevision) {
        logVerbose("auto-topic-label: topic changed during title persistence");
        return;
      }
      const afterSession = await getSessionEntryByIdAsync({
        agentId: dispatchContext.route.agentId,
        storePath: snapshot.storePath,
        sessionId,
      });
      if (
        afterSession?.sessionKey !== sessionKey ||
        afterSession.entry.sessionId !== sessionId ||
        afterSession.entry.lifecycleRevision !== lifecycleRevision ||
        afterSession.entry.topicName !== label ||
        afterSession.entry.displayName !== expectedDisplayName ||
        (shouldClaim
          ? afterSession.entry.label !== label
          : previousSessionLabel !== afterSession.entry.label)
      ) {
        // The native edit succeeded. Settle its name only if no newer Telegram
        // edit won; the previous session lifecycle no longer owns refinement.
        if (label !== currentName) {
          await updateTopicNameIfRevision(
            dispatchContext.chatId,
            topicThreadId,
            { name: label },
            topicNameScope,
            expectedRevision,
            { clearLabelState: true },
          );
        }
        logVerbose("auto-topic-label: session changed during title persistence");
        return;
      }
      await updateTopicNameIfRevision(
        dispatchContext.chatId,
        topicThreadId,
        {
          // Keeping the existing name must not clear an explicit Telegram edit.
          ...(label !== currentName ? { name: label } : {}),
          labelState: plan.state,
        },
        topicNameScope,
        expectedRevision,
      );
    } catch (err) {
      logVerbose(`auto-topic-label: failed: ${String(err)}`);
    }
  };
  const scheduleApprovedTopicLabel = (input: ApprovedTopicInput) => {
    if (!isDmTopic || !topicNameScope || isRoomEvent) {
      return;
    }
    const labelQueueKey = JSON.stringify([
      topicNameScope,
      dispatchContext.chatId,
      dispatchContext.threadSpec.id,
    ]);
    void runInDetachedAsyncContext(() =>
      topicLabelQueue.enqueue(labelQueueKey, () => scheduleDmTopicLabel(input)),
    ).catch((err: unknown) => logVerbose(`auto-topic-label: failed to schedule: ${String(err)}`));
  };
  return scheduleApprovedTopicLabel;
}
