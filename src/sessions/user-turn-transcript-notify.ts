import { readPersistedMediaFacts } from "../media/media-facts.js";
import { isOriginalVisibleUserInput } from "./session-self-snooze.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import { notifyCollectedInputPersisted } from "./user-turn-transcript-admission.js";
import type {
  UserTurnCollectedInputCommit,
  UserTurnOriginalInputCommit,
  UserTurnTranscriptRecorder,
} from "./user-turn-transcript.types.js";

export function createUserTurnPersistedNotifier(params: {
  pendingInputSources?: readonly UserTurnTranscriptRecorder[];
  pendingInputSourcesAreLossless?: true;
  committed: () => PersistedUserTurnMessage | undefined;
  fallback: () => PersistedUserTurnMessage | undefined;
  original: () => [PersistedUserTurnMessage | undefined, boolean];
  onMessagePersisted?: (message: PersistedUserTurnMessage) => void | Promise<void>;
  onApprovedMessagePersisted?: (message: PersistedUserTurnMessage) => void | Promise<void>;
  onError: (error: unknown) => void;
}) {
  let notified = false;
  let approvedNotified = false;
  const notify = (
    callback: (message: PersistedUserTurnMessage) => void | Promise<void>,
    message: PersistedUserTurnMessage,
  ) => {
    try {
      void Promise.resolve(callback(message)).catch(params.onError);
    } catch (error) {
      params.onError(error);
    }
  };
  return (persistedMessage?: PersistedUserTurnMessage) => {
    const approved = persistedMessage ?? params.committed();
    const message = approved ?? params.fallback();
    if (!message) {
      return;
    }
    const [original, blocked] = params.original();
    if (approved && !blocked && !approvedNotified) {
      approvedNotified = true;
      notifyCollectedInputPersisted(
        params.pendingInputSources,
        approved,
        original,
        params.pendingInputSourcesAreLossless === true,
      );
      if (params.onApprovedMessagePersisted) {
        notify(params.onApprovedMessagePersisted, approved);
      }
    }
    if (!notified && params.onMessagePersisted) {
      notified = true;
      notify(params.onMessagePersisted, message);
    }
  };
}

function projectCollectedInput(
  source: PersistedUserTurnMessage,
  approved: PersistedUserTurnMessage,
  unchanged: boolean,
): PersistedUserTurnMessage {
  const approvedKeys = new Set(
    (readPersistedMediaFacts(approved) ?? []).flatMap((fact) => fact.url ?? fact.path ?? []),
  );
  const media = (readPersistedMediaFacts(source) ?? []).filter((fact) =>
    approvedKeys.has(fact.url ?? fact.path ?? ""),
  );
  const metadata: PersistedUserTurnMessage["__openclaw"] = source["__openclaw"] && {
    ...source["__openclaw"],
    media,
  };
  if (metadata && !unchanged) {
    // A rewrite approved the aggregate, not the source's original text or mentions.
    delete metadata.workContext;
    delete metadata.appContext;
    delete metadata.humanMentions;
  }
  return {
    ...source,
    content: unchanged ? source.content : approved.content,
    ...(metadata ? { __openclaw: metadata } : {}),
  };
}

/** Preserve only source media also represented by the committed aggregate. */
export function createCollectedInputNotifier(
  original: () => [PersistedUserTurnMessage | undefined, boolean],
  notify: (message: PersistedUserTurnMessage) => void,
) {
  return (approved: PersistedUserTurnMessage, unchanged: boolean) => {
    const [source, blocked] = original();
    if (!source || blocked) {
      return;
    }
    notify(projectCollectedInput(source, approved, unchanged));
  };
}

export function createCollectedInputCommitNotifier(
  original: () => [PersistedUserTurnMessage | undefined, boolean],
  notify: (commit: UserTurnCollectedInputCommit) => void,
) {
  return (
    commit: UserTurnOriginalInputCommit,
    unchanged: boolean,
    sourceIndex: number,
    sourceCount: number,
  ): boolean => {
    const [source, blocked] = original();
    if (!source || blocked || !isOriginalVisibleUserInput(source)) {
      return false;
    }
    notify({
      ...commit,
      message: projectCollectedInput(source, commit.message, unchanged),
      collection: { sourceIndex, sourceCount, sourceContentsUnchanged: unchanged },
    });
    return true;
  };
}
