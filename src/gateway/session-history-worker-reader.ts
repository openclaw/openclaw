import { toUSVString } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionHistoryWorkerRequest,
  SessionHistoryWorkerResult,
} from "../config/sessions/session-history-types.js";
import type { prepareCliSessionHistoryReader } from "./cli-session-history.js";
import type { PreparedSessionHistoryReadTarget } from "./session-history-read.types.js";
import { createReadonlySessionHistoryReader } from "./session-history-readonly-reader.js";
import type { GatewaySessionStoreReadSources } from "./session-utils-store.types.js";

export async function readSessionHistoryRequest(
  request: SessionHistoryWorkerRequest,
  readTarget: PreparedSessionHistoryReadTarget,
): Promise<SessionHistoryWorkerResult> {
  const { sourceDiscovery, ...readerTarget } = readTarget;
  let resolveSourceDatabases: (() => GatewaySessionStoreReadSources) | undefined;
  if (sourceDiscovery) {
    const { resolveGatewaySessionStoreReadSources } =
      await import("./session-utils-store-candidates.js");
    resolveSourceDatabases = () => resolveGatewaySessionStoreReadSources(sourceDiscovery).sources;
  }
  const options = {
    readers: createReadonlySessionHistoryReader(readerTarget, resolveSourceDatabases),
    readOnly: true,
    deferProfileDisplay: true,
    resolveCronJobName: () => undefined,
  };
  if (request.kind === "recent-usage") {
    return {
      kind: "recent-usage",
      result: options.readers.readRecentUsage(request.params.maxBytes),
    };
  }
  if (request.kind === "history-event-page") {
    return {
      kind: "history-event-page",
      result: options.readers.readHistoryEventPage(request.params.options),
    };
  }
  if (request.kind === "active-accounting") {
    let seed: Extract<SessionHistoryWorkerResult, { kind: "active-accounting" }>["seed"];
    const result = options.readers.readTranscriptAccounting(request.params.options, (value) => {
      seed = value;
    });
    return { kind: "active-accounting", result, seed };
  }
  if (request.kind === "bounded-tail") {
    return {
      kind: "bounded-tail",
      result: options.readers.readBoundedMessageTail(request.params.options),
    };
  }
  if (request.kind === "recent-text") {
    return {
      kind: "recent-text",
      result: options.readers.readRecentConversationText(request.params.options),
    };
  }
  if (request.kind === "summary") {
    return {
      kind: "summary",
      result: await options.readers.readSessionTranscriptSummaryAsync(
        request.params.target,
        request.params.query,
      ),
    };
  }
  if (request.kind === "artifacts") {
    const { isCacheableArtifactSummaryListQuery, selectSessionArtifacts } =
      await import("./session-artifact-read.js");
    const query = request.params.query;
    if (isCacheableArtifactSummaryListQuery(query)) {
      const synced = await options.readers.readArtifactSummaries(
        query,
        request.params.summarySeed,
        request.params.assistantFallback,
      );
      return {
        kind: "artifacts",
        result: synced.result,
        ...(synced.summarySync ? { summarySync: synced.summarySync } : {}),
      };
    }
    return {
      kind: "artifacts",
      result: await selectSessionArtifacts(request.params.target, query, options.readers),
    };
  }
  if (request.kind === "message-page") {
    return {
      kind: "message-page",
      result: await options.readers.readSessionMessagesPageWithStatsAsync(
        request.params.target,
        request.params.options,
      ),
    };
  }
  if (request.kind === "around-id") {
    return {
      kind: "around-id",
      result: await options.readers.readSessionMessagesAroundIdWithStatsAsync(
        request.params.target,
        request.params.options,
      ),
    };
  }
  if (request.kind === "source-messages") {
    return {
      kind: "source-messages",
      result: await options.readers.readSessionMessagesWithSourceAsync(
        request.params.target,
        request.params.options,
      ),
    };
  }
  if (request.kind === "recent-page") {
    if (request.params.exactArchivePath) {
      const { ArchivedTranscriptReader } = await import("./session-transcript-archive-reader.js");
      return {
        kind: "recent-page",
        result: await new ArchivedTranscriptReader({
          exactArchivePath: request.params.exactArchivePath,
          sessionId: request.params.target.sessionId,
        }).readRecentWithStats(request.params.options),
      };
    }
    return {
      kind: "recent-page",
      result: await options.readers.readRecentSessionMessagesWithStatsAsync(
        request.params.target,
        request.params.options,
      ),
    };
  }
  if (request.kind === "reactions") {
    return { kind: "reactions", result: options.readers.readReactions() };
  }
  if (request.kind === "conversation-binding") {
    return {
      kind: "conversation-binding",
      result: options.readers.readConversationBinding(request.params.conversationRef),
    };
  }
  if (request.kind === "transcript-binding") {
    return {
      kind: "transcript-binding",
      binding: options.readers.readTranscriptBinding(request.params.ancestorOfSessionId),
    };
  }
  if (request.kind === "message-by-id") {
    const { target, messageId, options: lookupOptions } = request.params;
    return {
      kind: "message-by-id",
      result: await options.readers.readSessionMessageByIdAsync(target, messageId, lookupOptions),
    };
  }
  if (request.kind === "messages-by-ids") {
    const { target, batch } = request.params;
    return {
      kind: "messages-by-ids",
      result: await options.readers.readSessionMessagesByIdsAsync(target, batch),
    };
  }
  if (request.kind === "message-count") {
    return {
      kind: "message-count",
      count: await options.readers.readSessionMessageCountAsync(request.params.target),
    };
  }
  if (request.kind === "message-lookup") {
    return {
      kind: "message-lookup",
      messages: await options.readers.readSessionMessagesMatchingIdAsync(
        request.params.target,
        request.params.messageId,
      ),
    };
  }
  if (request.kind === "recent") {
    const { target, ...limits } = request.params;
    const { messages } = await options.readers.readRecentSessionMessagesWithStatsAsync(
      target,
      limits,
    );
    return { kind: "recent", messages };
  }
  if (request.kind === "delta") {
    const { prepareSessionHistoryDelta } = await import("./session-history-delta-visibility.js");
    return {
      kind: "delta",
      ...prepareSessionHistoryDelta(
        options.readers.readTranscriptDisplayDelta(request.params.limits),
        options.readers.subagentCoordination,
      ),
    };
  }
  if (request.kind === "inline-visibility") {
    const { prepareSessionHistorySubagentFacts } =
      await import("./session-history-delta-visibility.js");
    const { lookup } = request.params;
    return {
      kind: "inline-visibility",
      subagentCoordination: prepareSessionHistorySubagentFacts(
        options.readers.subagentCoordination,
        (recording) =>
          lookup.kind === "session"
            ? recording.isSubagentSession(lookup.sessionKey)
            : recording.isSubagentRunMessage(lookup.runId, lookup.messageSeq),
      ),
    };
  }
  if (request.kind === "rpc-message") {
    const { readChatHistoryMessageFromReaders } = await import("./cli-session-history.js");
    return {
      kind: "rpc-message",
      result: await readChatHistoryMessageFromReaders(request.params, options.readers),
    };
  }
  if (request.kind === "rpc") {
    const { readTranscriptSenderIdentity } = await import("../chat/sender-identity.js");
    const { getCliSessionBinding } = await import("../config/sessions/cli-session-binding.js");
    const { readCronJobNamesInDatabase } = await import("../cron/store/job-name.kernel.js");
    const { resolveCronStoreSelectionInDatabase } = await import("../cron/store/paths.js");
    const { runInScopedOpenClawAgentReadSnapshot } =
      await import("../state/openclaw-agent-db-readonly-scope.js");
    const { withExistingOpenClawStateDatabaseReadOnly } =
      await import("../state/openclaw-state-db-readonly.js");
    const { getUserProfileDisplaysNative } = await import("../state/user-profile-list.native.js");
    const { createCurrentUserProfileMessageProjector } =
      await import("./chat-display-projection.core.js");
    const { projectForwardedMessages, readForwardedCronJobIds } =
      await import("./chat-display-projection.history.js");
    const { projectChatHistoryWithReplies } = await import("./chat-history-reply-messages.js");
    const { resolveCurrentUserProfileDisplay } = await import("./current-user-profile-display.js");
    const { readChatHistoryPageKernel } = await import("./chat-history-page-kernel.js");
    const { encodeChatHistoryResponsePage } = await import("./chat-history-response-page.js");
    let cli: Awaited<ReturnType<typeof prepareCliSessionHistoryReader>>;
    try {
      const page = await runInScopedOpenClawAgentReadSnapshot(async () => {
        const { params } = request;
        const binding = getCliSessionBinding(params.entry, "claude-cli");
        let interrupted: string | undefined;
        if (
          !binding &&
          !params.ignoreCliSessionImports &&
          (params.provider === "anthropic" || params.provider === "claude-cli")
        ) {
          const tail = options.readers.readBoundedMessageTail({
            offset: 0,
            maxMessages: 65,
            maxBytes: 1024 * 1024,
          });
          for (const { event } of tail.events) {
            const meta = asOptionalRecord(
              asOptionalRecord(asOptionalRecord(event)?.message)?.["__openclaw"],
            );
            if (meta?.cliRestart === true && typeof meta.cliSessionId === "string") {
              interrupted = meta.cliSessionId;
            }
          }
        }
        cli =
          binding || interrupted
            ? await (
                await import("./cli-session-history.js")
              ).prepareCliSessionHistoryReader(params, options.readers, interrupted)
            : undefined;
        return readChatHistoryPageKernel(params, {
          ...options,
          ...(cli ? { readers: cli.readers, readMessageSequence: cli.sequence } : {}),
        });
      });
      cli?.applyPagination(page);
      const messages = page.messages.filter(
        (message): message is Record<string, unknown> => asOptionalRecord(message) !== undefined,
      );
      page.messages = await projectChatHistoryWithReplies(messages, (displayMessages) => {
        const profileIds = displayMessages.flatMap((message) => {
          const identity = readTranscriptSenderIdentity(
            asOptionalRecord(message["__openclaw"])?.senderIdentity,
          );
          return message.role === "user" && identity?.type === "profile" ? [identity.id] : [];
        });
        const { path, environment: env } = expectDefined(
          readTarget.stateDatabase,
          "RPC history requires its captured shared-state owner",
        );
        const state = { path, env };
        const jobIds = [...new Set(readForwardedCronJobIds(displayMessages).map(toUSVString))];
        const names = jobIds.length
          ? withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
              const selection = resolveCronStoreSelectionInDatabase(db, undefined, env);
              return selection.status === "ready"
                ? readCronJobNamesInDatabase(db, jobIds, selection.storeKey)
                : new Map<string, string>();
            }, state)
          : undefined;
        let profiles: ReturnType<typeof getUserProfileDisplaysNative> | undefined;
        const project = createCurrentUserProfileMessageProjector((id) =>
          resolveCurrentUserProfileDisplay(id, (senderId) =>
            (profiles ??= getUserProfileDisplaysNative(profileIds, state)).get(senderId),
          ),
        );
        return projectForwardedMessages(displayMessages, (jobId) =>
          names?.get(toUSVString(jobId)),
        ).map(project);
      });
      return {
        kind: "rpc",
        page: encodeChatHistoryResponsePage(page, request.params),
      };
    } finally {
      cli?.dispose();
    }
  }
  const { readSessionHistorySnapshotKernel } = await import("./session-history-snapshot.js");
  return {
    kind: "http",
    snapshot: await readSessionHistorySnapshotKernel(request.params, options),
  };
}
