import { resolveAgentDir, resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime";
import { runInDetachedAsyncContext } from "openclaw/plugin-sdk/concurrency-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import {
  advanceConversationLabelRefinement,
  generateConversationLabel,
  buildConversationLabelRefinementSource,
  resolveConversationLabelTaskSource,
} from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { prepareSkillCommandsForWorkspace } from "openclaw/plugin-sdk/skill-commands-runtime";
import { resolveAutoTopicLabelConfig } from "./auto-topic-label-config.js";
import type { resolveDispatchTelegramContext } from "./bot-message-dispatch-context.js";
import type {
  DispatchTelegramMessageParams,
  FreshTelegramSessionEntryLoader,
} from "./bot-message-dispatch.types.js";
import {
  canGenerateTelegramTopicLabel,
  hasSafeTelegramTopicDisplayName,
  isCurrentTelegramTopicLabelSession,
} from "./bot-topic-label-policy.js";
import { getTopicLabelMetadata, updateTopicNameIfRevision } from "./topic-name-cache.js";

const topicLabelQueue = new KeyedAsyncQueue();

type ApprovedChannelInput = { sessionKey: string; sessionId: string; text: string };
type TopicLabelSchedulerParams = Pick<
  DispatchTelegramMessageParams,
  "context" | "cfg" | "bot" | "telegramCfg"
> & {
  dispatchContext: Awaited<ReturnType<typeof resolveDispatchTelegramContext>>;
  loadFreshSessionEntry: FreshTelegramSessionEntryLoader;
  isDmTopic: boolean;
  isRoomEvent: boolean;
  isDispatchSuperseded: () => boolean;
  topicNameScope?: string;
  topicNameBeforeLabel?: string;
  initialSessionId?: string;
  initialLifecycleRevision?: string;
};

export function createTelegramTopicLabelScheduler(params: TopicLabelSchedulerParams) {
  const { context, cfg, bot, telegramCfg, dispatchContext, loadFreshSessionEntry } = params;
  return (input: ApprovedChannelInput): void => {
    const scope = params.topicNameScope;
    const threadId = dispatchContext.threadSpec.id;
    if (
      !params.isDmTopic ||
      params.isRoomEvent ||
      !scope ||
      threadId == null ||
      !input.sessionId ||
      input.sessionKey !== dispatchContext.ctxPayload.SessionKey
    ) {
      return;
    }
    const autoTopicConfig = resolveAutoTopicLabelConfig(
      dispatchContext.groupConfig && "autoTopicLabel" in dispatchContext.groupConfig
        ? dispatchContext.groupConfig.autoTopicLabel
        : undefined,
      telegramCfg.autoTopicLabel,
    );
    if (!autoTopicConfig) {
      return;
    }
    const sourceMessageId = String(
      dispatchContext.ctxPayload.MessageSid ?? dispatchContext.msg.message_id,
    );
    const queueKey = JSON.stringify([scope, dispatchContext.chatId, threadId]);
    void runInDetachedAsyncContext(() =>
      topicLabelQueue.enqueue(queueKey, async () => {
        if (params.isDispatchSuperseded()) {
          return;
        }
        loadFreshSessionEntry.clear();
        const before = await loadFreshSessionEntry(dispatchContext.route.agentId, input.sessionKey);
        if (
          !before.entry?.sessionId ||
          before.entry.sessionId !== input.sessionId ||
          (params.initialSessionId &&
            (params.initialSessionId !== before.entry.sessionId ||
              params.initialLifecycleRevision !== before.entry.lifecycleRevision)) ||
          before.entry.label?.trim()
        ) {
          logVerbose("auto-topic-label: session changed or has a manual name, skipping");
          return;
        }
        const skillCommands = input.text.trimStart().startsWith("/")
          ? await prepareSkillCommandsForWorkspace({
              cfg,
              agentId: dispatchContext.route.agentId,
              workspaceDir: resolveAgentWorkspaceDir(cfg, dispatchContext.route.agentId),
              sessionEntry: before.entry,
              sessionKey: input.sessionKey,
              skillFilter: context.skillFilter,
            })
          : [];
        const source = resolveConversationLabelTaskSource(input.text, skillCommands);
        if (!source) {
          return;
        }
        const metadata = await getTopicLabelMetadata(dispatchContext.chatId, threadId, scope);
        if (!hasSafeTelegramTopicDisplayName(before.entry, metadata)) {
          logVerbose("auto-topic-label: session changed or has a manual name, skipping");
          return;
        }
        const state = metadata?.refinement;
        if (
          (before.entry.topicName?.trim() && before.entry.topicName !== metadata?.name) ||
          (!state &&
            metadata &&
            params.topicNameBeforeLabel?.trim() &&
            params.topicNameBeforeLabel !== metadata.name)
        ) {
          return;
        }
        let currentName: string | undefined;
        let currentRevision: number | undefined;
        let nextState = state;
        if (state && metadata) {
          currentName = metadata.name;
          currentRevision = metadata.nameRevision;
          nextState = advanceConversationLabelRefinement({
            state,
            sessionId: before.entry.sessionId,
            lifecycleRevision: before.entry.lifecycleRevision,
            currentName,
            currentNameRevision: currentRevision,
            messageId: sourceMessageId,
            userMessage: input.text,
            skillCommands,
          });
          if (!nextState) {
            return;
          }
          if (
            !(await updateTopicNameIfRevision(
              dispatchContext.chatId,
              threadId,
              { refinement: nextState },
              currentRevision,
              scope,
            ))
          ) {
            return;
          }
          if (nextState.remainingMessages > 0) {
            return;
          }
        } else {
          currentName = metadata?.name ?? before.entry.topicName ?? params.topicNameBeforeLabel;
          const implicitName = metadata?.isNameImplicit ? metadata.name : undefined;
          if (
            !canGenerateTelegramTopicLabel(
              before.entry,
              currentName,
              implicitName,
              Boolean(metadata),
            ) ||
            (metadata && metadata.name !== currentName) ||
            (before.entry.systemSent && currentName !== "New Thread" && !implicitName)
          ) {
            logVerbose("auto-topic-label: topic name or session changed, skipping rename");
            return;
          }
          currentRevision = metadata?.nameRevision;
        }

        const namingSource = state ? buildConversationLabelRefinementSource(state, source) : source;
        const label = await generateConversationLabel({
          userMessage: namingSource,
          prompt: autoTopicConfig.prompt,
          maxLength: 128,
          cfg,
          agentId: dispatchContext.route.agentId,
          agentDir: resolveAgentDir(cfg, dispatchContext.route.agentId),
        });
        if (!label) {
          return;
        }
        loadFreshSessionEntry.clear();
        const current = await loadFreshSessionEntry(
          dispatchContext.route.agentId,
          input.sessionKey,
        );
        const observed = await getTopicLabelMetadata(dispatchContext.chatId, threadId, scope);
        if (
          params.isDispatchSuperseded() ||
          !isCurrentTelegramTopicLabelSession(before.entry, current.entry) ||
          observed?.nameRevision !== currentRevision ||
          (observed && observed.name !== currentName)
        ) {
          logVerbose("auto-topic-label: session or topic changed, skipping rename");
          return;
        }
        if (label !== currentName) {
          await bot.api.editForumTopic(dispatchContext.chatId, threadId, { name: label });
        }
        const afterEdit = await getTopicLabelMetadata(dispatchContext.chatId, threadId, scope);
        loadFreshSessionEntry.clear();
        const afterSession = await loadFreshSessionEntry(
          dispatchContext.route.agentId,
          input.sessionKey,
        );
        if (
          params.isDispatchSuperseded() ||
          afterEdit?.nameRevision !== currentRevision ||
          (afterEdit && afterEdit.name !== currentName) ||
          !isCurrentTelegramTopicLabelSession(before.entry, afterSession.entry)
        ) {
          return;
        }
        if (
          currentRevision === undefined ||
          !(await updateTopicNameIfRevision(
            dispatchContext.chatId,
            threadId,
            {
              name: label,
              refinement: {
                sessionId: before.entry.sessionId,
                ...(before.entry.lifecycleRevision
                  ? { lifecycleRevision: before.entry.lifecycleRevision }
                  : {}),
                generatedName: label,
                generatedNameRevision: (currentRevision ?? 0) + 1,
                ...(state?.implicitDisplayName
                  ? { implicitDisplayName: state.implicitDisplayName }
                  : metadata?.isNameImplicit && before.entry.displayName === metadata.name
                    ? { implicitDisplayName: metadata.name }
                    : {}),
                remainingMessages: state ? 0 : 6,
                seenMessageIds: state ? nextState?.seenMessageIds : [sourceMessageId],
              },
            },
            currentRevision,
            scope,
          ))
        ) {
          return;
        }
        // Telegram may not echo the successful edit; record its thread label only
        // while the same session generation and title fields still own the write.
        await context.turn.recordInboundSession({
          storePath: context.turn.storePath,
          sessionKey: input.sessionKey,
          ctx: { ...dispatchContext.ctxPayload, ThreadLabel: label },
          createIfMissing: false,
          onRecordError: context.turn.record.onRecordError,
          expectedTitle: {
            sessionId: before.entry.sessionId,
            lifecycleRevision: before.entry.lifecycleRevision ?? null,
            label: before.entry.label ?? null,
            displayName: before.entry.displayName ?? null,
            topicName: before.entry.topicName ?? null,
          },
        });
      }),
    ).catch((error: unknown) => logVerbose(`auto-topic-label: failed: ${String(error)}`));
  };
}
