import { publishTranscriptUpdate } from "../config/sessions/session-accessor.sqlite-events.js";
import {
  capturePreparedTranscriptModelPromptProjection,
  rewritePreparedTranscriptMessageAtAnchor,
} from "../config/sessions/session-message-rewrite.js";
import {
  isUserMessage,
  prepareModelPromptProjection,
  readModelPromptProjection,
} from "./user-turn-transcript.message.js";
import { normalizePersistedSteerTargetRunId } from "./user-turn-transcript.metadata.js";
import type {
  NativeSteerInputIdentity,
  PersistedUserTurnMessage,
  PreparedModelPromptProjection,
  UserTurnTranscriptAdmissionReceipt,
} from "./user-turn-transcript.types.js";

export async function confirmPersistedSteerTargetRunId(params: {
  admission: UserTurnTranscriptAdmissionReceipt;
  targetRunId: string;
  nativeInputIdentity?: NativeSteerInputIdentity;
}): Promise<
  | {
      admission: UserTurnTranscriptAdmissionReceipt;
      message: PersistedUserTurnMessage;
    }
  | undefined
> {
  const rewritten = await rewritePreparedTranscriptMessageAtAnchor(params.admission, (message) => {
    if (!isUserMessage(message)) {
      return undefined;
    }
    const metadata = message["__openclaw"];
    const currentTarget = normalizePersistedSteerTargetRunId(metadata?.steerTargetRunId);
    const identity = params.nativeInputIdentity;
    let changed = currentTarget !== params.targetRunId;
    if (identity) {
      for (const key of ["importedFrom", "cliSessionId", "externalId"] as const) {
        const existing = metadata?.[key];
        if (existing !== undefined && existing !== identity[key]) {
          throw new Error("Accepted native identity conflicts with the committed user turn");
        }
        changed ||= existing === undefined;
      }
    }
    if (!changed) {
      return undefined;
    }
    return {
      ...message,
      __openclaw: { ...metadata, steerTargetRunId: params.targetRunId, ...identity },
    };
  });
  if (!rewritten) {
    return undefined;
  }
  const admission = { ...params.admission, generation: rewritten.generation };
  await publishTranscriptUpdate(admission, {
    message: rewritten.message,
    messageId: admission.entryId,
    messageSeq: admission.activeMessagePosition + 1,
  });
  return { admission, message: rewritten.message };
}

type ModelPromptProjectionParams = {
  admission: UserTurnTranscriptAdmissionReceipt;
  message: PersistedUserTurnMessage;
  text: string;
  assertCurrent: () => void;
  assertWritable: () => void;
  /** The turn already reached a provider: with no projection, its transcript text is frozen. */
  dispatched: boolean;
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
  if (params.dispatched) {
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
