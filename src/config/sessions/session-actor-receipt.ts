import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionActorCommandContext,
  SessionActorHotState,
  SessionActorOutcome,
  SessionActorPhase,
  SessionActorPhaseResults,
  SessionActorReceipt,
  SessionActorReducerOutcome,
} from "./session-actor-contract.js";
import { attachSessionEntrySnapshots } from "./session-entry-snapshot-values.js";
import type { PendingInputMutationReceipt } from "./session-pending-input-operations.types.js";

export type SessionActorEntryReference = Pick<
  SessionActorHotState,
  "target" | "entry" | "writeToken"
>;

type HotStateArrayField = "dependencySessionIds" | "participants" | "members" | "pendingInputs";

const HOT_STATE_ARRAY_FIELDS: readonly HotStateArrayField[] = [
  "dependencySessionIds",
  "participants",
  "members",
  "pendingInputs",
];

type WireSessionActorHotState = Omit<SessionActorHotState, "target" | HotStateArrayField> & {
  target?: SessionActorHotState["target"];
  dependencySessionIds?: SessionActorHotState["dependencySessionIds"];
  participants?: SessionActorHotState["participants"];
  members?: SessionActorHotState["members"];
  pendingInputs?: SessionActorHotState["pendingInputs"];
};

type CommittedOutcome<Value> = Extract<SessionActorOutcome<Value>, { kind: "committed" }>;

export type SessionActorCommittedWireOutcome<Value> = Omit<CommittedOutcome<Value>, "receipt"> & {
  receipt: Omit<SessionActorReceipt, "postimage"> & {
    postimage: WireSessionActorHotState;
    entryReference?: true;
    entryDelta?: { values: [string, unknown][]; removed: string[] };
    entryMetadataReferences?: number[];
    appendMessageReference?: number;
    unchangedPostimageFields?: HotStateArrayField[];
  };
};

function isSessionActorHotState(
  reference: SessionActorEntryReference | undefined,
): reference is SessionActorHotState {
  return reference !== undefined && "transcript" in reference;
}

function projectUnchangedHotStateFields(
  after: SessionActorHotState,
  before: SessionActorHotState,
): { postimage: WireSessionActorHotState; unchangedFields?: HotStateArrayField[] } {
  const postimage: WireSessionActorHotState = {
    ...after,
    target: undefined,
    entry: undefined,
  };
  let unchangedFields: HotStateArrayField[] | undefined;
  for (const field of HOT_STATE_ARRAY_FIELDS) {
    const beforeValue = before[field];
    const afterValue = after[field];
    if (
      beforeValue === afterValue ||
      (beforeValue.length === afterValue.length && isDeepStrictEqual(beforeValue, afterValue))
    ) {
      delete postimage[field];
      (unchangedFields ??= []).push(field);
    }
  }
  return { postimage, unchangedFields };
}

export function projectSessionActorCommittedOutcome<
  Value extends SessionActorPhaseResults[SessionActorPhase],
>(
  outcome: CommittedOutcome<Value>,
  reference: SessionActorEntryReference | undefined,
  reusePreparedAppendMessage?: true,
  useHotStateReference?: true,
): SessionActorCommittedWireOutcome<Value> {
  const { receipt }: CommittedOutcome<Value> & SessionActorCommittedWireOutcome<Value> = outcome;
  if (reusePreparedAppendMessage) {
    const snapshot = receipt.transcript.append?.value.snapshot;
    const result = snapshot?.ok && snapshot.value.result;
    if (result && result.appended && "messageId" in result && result.message === undefined) {
      for (const [index, row] of (receipt.transcript.appendedEvents ?? []).entries()) {
        const { event } = row;
        if (isRecord(event) && event.type === "message" && event.id === result.messageId) {
          const { message: _message, ...envelope } = event;
          row.event = envelope;
          receipt.appendMessageReference = index;
          break;
        }
      }
    }
  }
  if (
    receipt.transcript.append?.initialEntry ||
    receipt.postimage.target !== reference?.target ||
    (receipt.postimage.entry !== reference.entry && (!receipt.postimage.entry || !reference.entry))
  ) {
    return outcome;
  }
  const entry = receipt.postimage.entry;
  const base = reference.entry;
  const entryDelta =
    entry && base && entry !== base
      ? {
          values: Object.entries(entry).filter(
            ([key, field]) =>
              !Object.hasOwn(base, key) || !isDeepStrictEqual(field, Reflect.get(base, key)),
          ),
          removed: Object.keys(base).filter((key) => !Object.hasOwn(entry, key)),
        }
      : undefined;
  let entryMetadataReferences: number[] | undefined;
  const entryMetadata = receipt.entryMetadata?.map((metadata, index) => {
    const key = receipt.postimage.target.sessionKey;
    const fact = metadata.facts.get(key);
    if (fact?.kind !== "postimage" || !entry || !isDeepStrictEqual(fact.value.fullEntry, entry)) {
      return metadata;
    }
    (entryMetadataReferences ??= []).push(index);
    return {
      ...metadata,
      facts: new Map(metadata.facts).set(key, {
        ...fact,
        value: { ...fact.value, fullEntry: undefined },
      }),
    };
  });
  const projectedHotState =
    useHotStateReference && isSessionActorHotState(reference)
      ? projectUnchangedHotStateFields(receipt.postimage, reference)
      : { postimage: { ...receipt.postimage, target: undefined, entry: undefined } };
  return {
    ...outcome,
    receipt: {
      ...receipt,
      entryReference: true,
      ...(entryDelta ? { entryDelta } : {}),
      entryMetadata,
      ...(entryMetadataReferences ? { entryMetadataReferences } : {}),
      ...(projectedHotState.unchangedFields
        ? { unchangedPostimageFields: projectedHotState.unchangedFields }
        : {}),
      postimage: projectedHotState.postimage,
    },
  };
}

export function restoreSessionActorCommittedOutcome<Value>(
  outcome: SessionActorCommittedWireOutcome<Value>,
  reference: SessionActorEntryReference | undefined,
  preparedAppendMessage?: object,
): CommittedOutcome<Value> {
  const { receipt } = outcome;
  if (receipt.appendMessageReference !== undefined) {
    const row = receipt.transcript.appendedEvents?.[receipt.appendMessageReference];
    if (!preparedAppendMessage || !isRecord(row?.event)) {
      throw new Error("Session actor receipt append message reference is unavailable");
    }
    row.event.message = preparedAppendMessage;
    delete receipt.appendMessageReference;
  }
  if (receipt.unchangedPostimageFields !== undefined) {
    if (!isSessionActorHotState(reference)) {
      throw new Error("Session actor receipt hot state reference is unavailable");
    }
    for (const field of receipt.unchangedPostimageFields) {
      Reflect.set(receipt.postimage, field, reference[field]);
    }
    delete receipt.unchangedPostimageFields;
  }
  if (receipt.entryReference !== undefined) {
    if (!reference) {
      throw new Error("Session actor receipt entry reference is unavailable");
    }
    const delta = receipt.entryDelta;
    const entry = delta
      ? { ...reference.entry!, ...Object.fromEntries(delta.values) }
      : reference.entry;
    if (delta && entry) {
      for (const key of delta.removed) {
        Reflect.deleteProperty(entry, key);
      }
    }
    receipt.postimage.target = reference.target;
    receipt.postimage.entry = entry;
    for (const index of receipt.entryMetadataReferences ?? []) {
      const fact = receipt.entryMetadata![index]!.facts.get(reference.target.sessionKey);
      if (fact?.kind === "postimage") {
        fact.value.fullEntry = entry;
        fact.value.entry = attachSessionEntrySnapshots({ ...entry! }, {}, "list");
      }
    }
    delete receipt.entryReference;
    delete receipt.entryDelta;
    delete receipt.entryMetadataReferences;
  }
  if (!receipt.postimage.target) {
    throw new Error("Session actor receipt target is unavailable");
  }
  for (const { event } of receipt.transcript.appendedEvents ?? []) {
    if (
      !isRecord(event) ||
      event.type !== "custom" ||
      event.customType !== "openclaw.system-prompt"
    ) {
      continue;
    }
    const { data } = event;
    if (isRecord(data) && typeof data.prefix === "string" && data.renderedPrefix === data.prefix) {
      data.renderedPrefix = data.prefix;
    }
  }
  // SAFETY: The full receipt carries the target; an admitted preimage supplies it for a reference.
  return outcome as CommittedOutcome<Value>;
}

function collectAppendedEvents(
  before: SessionActorHotState,
  after: SessionActorHotState,
  payloads: ReadonlyMap<number, { event: unknown; serializedBytes: number }> | undefined,
  rewrittenGeneration = before.transcript.version.generation,
): SessionActorReceipt["transcript"]["appendedEvents"] {
  if (!payloads || rewrittenGeneration !== after.transcript.version.generation) {
    return undefined;
  }
  const beforeSeq = before.transcript.version.rawSeq ?? -1;
  const afterSeq = after.transcript.version.rawSeq ?? -1;
  if (afterSeq < beforeSeq) {
    return undefined;
  }
  const events: NonNullable<SessionActorReceipt["transcript"]["appendedEvents"]> = [];
  for (let rawSeq = beforeSeq + 1; rawSeq <= afterSeq; rawSeq += 1) {
    const payload = payloads.get(rawSeq);
    if (!payload) {
      return undefined;
    }
    events.push({ rawSeq, event: payload.event, serializedBytes: payload.serializedBytes });
  }
  return events;
}

export function createSessionActorCommittedOutcome<
  Value extends SessionActorPhaseResults[SessionActorPhase],
>(params: {
  phase: SessionActorPhase;
  command: Pick<SessionActorCommandContext, "commandId" | "phaseId">;
  before: SessionActorHotState;
  after: SessionActorHotState;
  payloads?: ReadonlyMap<number, { event: unknown; serializedBytes: number }>;
  transcriptAuthority?: SessionActorReceipt["transcript"]["authorityReceipts"];
  conversationPublication?: SessionActorReceipt["conversationPublication"];
  entryMetadata?: SessionActorReceipt["entryMetadata"];
  applied: {
    value: Value;
    pendingInputMutationReceipt?: PendingInputMutationReceipt;
    reducers: SessionActorReducerOutcome[];
  };
}): Extract<SessionActorOutcome<Value>, { kind: "committed" }> {
  const { phase, command, before, after, applied } = params;
  const value: SessionActorPhaseResults[SessionActorPhase] = applied.value;
  const turn =
    value && "kind" in value && value.kind === "session-turn"
      ? value
      : value && "turn" in value
        ? value.turn
        : undefined;
  const append =
    value && "kind" in value && (value.kind === "message" || value.kind === "metadata")
      ? value
      : value && "append" in value
        ? value.append
        : undefined;
  const appended = append?.value.snapshot.ok ? append.value.snapshot.value.result : undefined;
  return {
    kind: "committed" as const,
    value: applied.value,
    receipt: {
      kind: "session-actor-committed" as const,
      commandId: command.commandId,
      phaseId: command.phaseId,
      phase,
      beforeVersion: before.version,
      afterVersion: after.version,
      transcript: {
        before: before.transcript.version,
        after: after.transcript.version,
        appendedMessages:
          turn?.result.appendedMessages ?? (appended && "messageId" in appended ? [appended] : []),
        appendedEvents: collectAppendedEvents(
          before,
          after,
          params.payloads,
          append?.modelPromptProjection?.after.generation,
        ),
        authorityReceipts: params.transcriptAuthority,
        append,
        projectionNeedsReconcile:
          Boolean(turn?.projectionNeedsReconcile) ||
          Boolean(append?.value.projectionNeedsReconcile) ||
          Boolean(append?.header?.projectionNeedsReconcile) ||
          Boolean(value && "projectionNeedsReconcile" in value && value.projectionNeedsReconcile),
      },
      conversationPublication: params.conversationPublication,
      entryMetadata: params.entryMetadata,
      pendingInputReceipt: turn?.custody ?? append?.value.pendingInputReceipt,
      pendingInputMutationReceipt: applied.pendingInputMutationReceipt,
      reducers: applied.reducers,
      postimage: after,
    },
  };
}
