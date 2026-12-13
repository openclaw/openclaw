import { readPersistedMediaFacts } from "../media/media-facts.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import { notifyCollectedInputPersisted } from "./user-turn-transcript-admission.js";
import type { UserTurnTranscriptRecorder } from "./user-turn-transcript.types.js";

export function createUserTurnPersistedNotifier(params: {
  pendingInputSources?: readonly UserTurnTranscriptRecorder[];
  pendingInputSourcesAreLossless?: true;
  submittedText: () => string | undefined;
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
        // Persistence protects the original transport attachments even if a hook
        // rewrites the text. Only pass them to naming for unchanged input.
        const metadata = approved["__openclaw"];
        const text =
          Array.isArray(metadata?.media) && metadata.media.length > 0
            ? (extractTextFromChatContent(approved.content, {
                joinWith: "\n",
                normalizeText: (value) => value,
              }) ?? "")
            : undefined;
        if (text !== undefined && text !== params.submittedText()) {
          const projected: NonNullable<PersistedUserTurnMessage["__openclaw"]> = {
            ...metadata,
            media: [],
          };
          delete projected.mediaImageLayout;
          notify(params.onApprovedMessagePersisted, { ...approved, __openclaw: projected });
        } else {
          notify(params.onApprovedMessagePersisted, approved);
        }
      }
    }
    if (!notified && params.onMessagePersisted) {
      notified = true;
      notify(params.onMessagePersisted, message);
    }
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
    const approvedKeys = new Set(
      (readPersistedMediaFacts(approved) ?? []).flatMap((fact) => fact.url ?? fact.path ?? []),
    );
    const media = (readPersistedMediaFacts(source) ?? []).filter((fact) =>
      approvedKeys.has(fact.url ?? fact.path ?? ""),
    );
    const metadata = source["__openclaw"];
    notify({
      ...source,
      content: unchanged ? source.content : approved.content,
      ...(metadata ? { __openclaw: { ...metadata, media } } : {}),
    });
  };
}
