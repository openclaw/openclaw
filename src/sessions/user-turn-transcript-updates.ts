import { publishTranscriptUpdate } from "../config/sessions/session-accessor.sqlite-events.js";
import {
  capturePreparedTranscriptModelPromptProjection,
  rewritePreparedTranscriptMessageAtAnchor,
} from "../config/sessions/session-message-rewrite.js";
import { readPersistedMediaFacts } from "../media/media-facts.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import {
  isUserMessage,
  prepareModelPromptProjection,
  readModelPromptProjection,
} from "./user-turn-transcript.message.js";
import { normalizePersistedSteerTargetRunId } from "./user-turn-transcript.metadata.js";
import type {
  NativeSteerInputIdentity,
  PreparedModelPromptProjection,
  UserTurnMediaNotice,
  UserTurnTranscriptAdmissionReceipt,
} from "./user-turn-transcript.types.js";

export async function confirmPersistedSteerTargetRunId(
  receipt: UserTurnTranscriptAdmissionReceipt,
  targetRunId: string,
  nativeInputIdentity?: NativeSteerInputIdentity,
): Promise<
  | {
      admission: UserTurnTranscriptAdmissionReceipt;
      message: PersistedUserTurnMessage;
    }
  | undefined
> {
  const rewritten = await rewritePreparedTranscriptMessageAtAnchor(receipt, (message) => {
    if (!isUserMessage(message)) {
      return undefined;
    }
    const existing = message["__openclaw"];
    let changed = normalizePersistedSteerTargetRunId(existing?.steerTargetRunId) !== targetRunId;
    for (const [key, value] of Object.entries(nativeInputIdentity ?? {})) {
      if (existing?.[key] === value) {
        continue;
      }
      if (existing?.[key] !== undefined) {
        throw new Error(
          "Accepted native input identity conflicts with the committed transcript row.",
        );
      }
      changed = true;
    }
    return changed
      ? {
          ...message,
          __openclaw: { ...existing, steerTargetRunId: targetRunId, ...nativeInputIdentity },
        }
      : undefined;
  });
  if (!rewritten) {
    return undefined;
  }
  const admission = { ...receipt, generation: rewritten.generation };
  await publishTranscriptUpdate(admission, {
    message: rewritten.message,
    messageId: admission.entryId,
    messageSeq: admission.activeMessagePosition + 1,
  });
  return { admission, message: rewritten.message };
}

async function annotateMediaNotices(
  admission: UserTurnTranscriptAdmissionReceipt,
  notices: readonly UserTurnMediaNotice[],
) {
  const rewritten = await rewritePreparedTranscriptMessageAtAnchor(admission, (message) => {
    if (!isUserMessage(message)) {
      return undefined;
    }
    const media = readPersistedMediaFacts(message);
    const metadata = { ...message["__openclaw"] };
    let changed = false;
    for (const notice of notices) {
      const matchesAttachment = media?.some(
        (fact) =>
          (fact.url === notice.reference || fact.path === notice.reference) &&
          (notice.kind !== "audio-api-key-required" || !fact.transcribed),
      );
      if (!matchesAttachment) {
        continue;
      }
      if (notice.kind === "audio-api-key-required") {
        if (!metadata.audioApiKeyRequired) {
          metadata.audioApiKeyRequired = notice.provider;
          changed = true;
        }
      } else if (!metadata.imageAutoAnalysisUnavailable) {
        metadata.imageAutoAnalysisUnavailable = true;
        changed = true;
      }
    }
    return changed ? { ...message, __openclaw: metadata } : undefined;
  });
  if (!rewritten) {
    return undefined;
  }
  const next = { ...admission, generation: rewritten.generation };
  await publishTranscriptUpdate(next, {
    message: rewritten.message,
    messageId: next.entryId,
    messageSeq: next.activeMessagePosition + 1,
  });
  return { admission: next, message: rewritten.message };
}

export function createUserTurnMediaNoticeCapture(params: {
  admission: () => UserTurnTranscriptAdmissionReceipt | undefined;
  admitting: () => Promise<void> | undefined;
  onCommitted: (
    admission: UserTurnTranscriptAdmissionReceipt,
    message: PersistedUserTurnMessage,
  ) => void;
  onError: (error: unknown) => void;
}) {
  let pending: readonly UserTurnMediaNotice[] | undefined;
  const stamp = async () => {
    const admission = params.admission();
    if (!admission || !pending) {
      return;
    }
    const notices = pending;
    pending = undefined;
    await annotateMediaNotices(admission, notices).then(
      (annotated) => annotated && params.onCommitted(annotated.admission, annotated.message),
      params.onError,
    );
  };
  return {
    afterAdmission: async (published: void | Promise<void>) => {
      await published;
      await stamp();
    },
    record: async (notices: readonly UserTurnMediaNotice[]) => {
      if (notices.length > 0) {
        pending = notices;
        await params.admitting();
        await stamp();
      }
    },
  };
}

type ModelPromptProjectionParams = {
  admission: UserTurnTranscriptAdmissionReceipt;
  message: PersistedUserTurnMessage;
  text: string;
  assertCurrent: () => void;
  assertWritable: () => void;
  /**
   * An `external` harness (its runtime builds the prompt) already dispatched the turn without
   * a projection: its transcript text stays frozen. A `captures` dispatch never reaches here.
   */
  externalDispatch: boolean;
  onCommitted: (
    admission: UserTurnTranscriptAdmissionReceipt,
    message: PersistedUserTurnMessage,
  ) => void;
};

export function preparePersistedModelPromptProjection(
  params: ModelPromptProjectionParams,
): PreparedModelPromptProjection | undefined {
  if (readModelPromptProjection(params.message) !== undefined) {
    prepareModelPromptProjection(params.message, params.text);
    return undefined;
  }
  if (params.externalDispatch) {
    return undefined;
  }
  params.assertWritable();
  return {
    intent: { anchor: params.admission, text: params.text },
    async onCommitted(rewritten) {
      if (!rewritten || !isUserMessage(rewritten.message)) {
        throw new Error("Model prompt projection lost its canonical user turn");
      }
      const admission = { ...params.admission, generation: rewritten.generation };
      params.onCommitted(admission, rewritten.message);
      if (!rewritten.unchanged) {
        await publishTranscriptUpdate(admission, {
          message: rewritten.message,
          messageId: admission.entryId,
          messageSeq: admission.activeMessagePosition + 1,
        });
      }
      return rewritten.message;
    },
  };
}

export async function capturePersistedModelPromptProjection(
  params: ModelPromptProjectionParams,
): Promise<PersistedUserTurnMessage> {
  const prepared = preparePersistedModelPromptProjection(params);
  if (!prepared) {
    return params.message;
  }
  const rewritten = await capturePreparedTranscriptModelPromptProjection(
    prepared.intent.anchor,
    prepared.intent.text,
    params.assertWritable,
  );
  const message = await prepared.onCommitted(rewritten);
  params.assertCurrent();
  return message;
}
