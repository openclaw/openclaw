import type {
  DurableComposerDraftScope,
  DurableQuestionDraft,
} from "../../../lib/chat/composer-draft-store.runtime.ts";
import {
  loadDurableComposerStore,
  readDurableComposerDraft,
} from "../../../lib/chat/composer-draft-store.ts";
import { nextDraftRevision } from "../../../lib/chat/outbox-store-draft-state.ts";
import { CHAT_DRAFT_PREFIX } from "../../../lib/chat/outbox-store-scope.ts";
import type { AsyncQuestionDraft } from "./chat-async-question.types.ts";

export type AsyncQuestionDraftSession = {
  scope: DurableComposerDraftScope;
  drafts: Map<string, AsyncQuestionDraft>;
  resolved: ReadonlySet<string>;
  revision: number;
  writeId?: string;
  saved: string;
  attempted?: string;
  intentRevision?: number;
  loaded: boolean;
  invalidated?: boolean;
  load?: Promise<void>;
  write?: Promise<void>;
  error?: "storage" | "conflict";
  onChange: () => void;
};

function snapshot(session: AsyncQuestionDraftSession): DurableQuestionDraft[] {
  return [...session.drafts].flatMap(([itemId, draft]) =>
    !session.resolved.has(itemId) &&
    draft.signature &&
    (draft.edited || draft.reopenedAfterBoundary || draft.status === "skipped")
      ? [
          {
            itemId,
            signature: draft.signature,
            edited: draft.edited === true,
            ...(draft.status === "skipped" ? { dismissed: true } : {}),
            answers: [...draft.answers.values()].map((answer) => ({
              selected: [...answer.selected],
              freeText: answer.freeText,
            })),
            ...(draft.reopenedAfterBoundary
              ? { reopenedAfterBoundary: draft.reopenedAfterBoundary }
              : {}),
          },
        ]
      : [],
  );
}

const QUESTION_PREFIX = "questions:v1:chat:v3:";
const SPLIT_PREFIX = QUESTION_PREFIX + CHAT_DRAFT_PREFIX;

export function restoreAsyncQuestionDrafts(session: AsyncQuestionDraftSession): void {
  if (session.load) {
    return;
  }
  const { scopeKey } = session.scope;
  const split = scopeKey.startsWith(SPLIT_PREFIX);
  if (split && !session.drafts.size) {
    return;
  }
  session.load = (async () => {
    const result = await readDurableComposerDraft(session.scope);
    // A legacy record may contain answers from both threads. Only read it before the
    // first thread-specific write or deletion, and never use its revision for writes.
    const legacy =
      split && result.status === "not-found" && result.revision === undefined
        ? await readDurableComposerDraft({
            ...session.scope,
            scopeKey: QUESTION_PREFIX + scopeKey.slice(SPLIT_PREFIX.length).toLowerCase(),
          })
        : undefined;
    if (result.status === "storage-failed" || legacy?.status === "storage-failed") {
      session.error = "storage";
      session.onChange();
      return;
    }
    session.revision = result.status === "found" ? result.draft.revision : (result.revision ?? 0);
    session.writeId = result.status === "found" ? result.draft.writeId : result.writeId;
    if (
      result.status === "not-found" &&
      result.revision !== undefined &&
      result.revision >= (session.intentRevision ?? 0)
    ) {
      session.drafts.clear();
    }
    let stored = result.status === "found" ? (result.draft.questionDrafts ?? []) : [];
    if (legacy?.status === "found") {
      stored = (legacy.draft.questionDrafts ?? []).filter(
        (draft) => session.drafts.get(draft.itemId)?.signature === draft.signature,
      );
    }
    session.saved = JSON.stringify(stored);
    for (const draft of stored) {
      const current = session.drafts.get(draft.itemId);
      const admitted = current?.status === "submitted" && current.admittedQueueId;
      if (
        session.resolved.has(draft.itemId) ||
        current?.edited ||
        (current?.status && !admitted) ||
        (current?.signature && current.signature !== draft.signature)
      ) {
        continue;
      }
      session.drafts.set(draft.itemId, {
        signature: draft.signature,
        edited: draft.edited,
        status: admitted ? "submitted" : draft.dismissed ? "skipped" : undefined,
        admittedQueueId: current?.admittedQueueId,
        answers: new Map(
          draft.answers.map((answer, index) => [
            String(index),
            {
              selected: new Set(answer.selected),
              freeText: answer.freeText,
            },
          ]),
        ),
        reopenedAfterBoundary: current?.reopenedAfterBoundary ?? draft.reopenedAfterBoundary,
      });
    }
    session.loaded = true;
    session.onChange();
  })().catch(() => {
    session.error = "storage";
    session.onChange();
  });
}

export function persistAsyncQuestionDrafts(
  session: AsyncQuestionDraftSession,
  newIntent = false,
): void {
  if (newIntent) {
    session.intentRevision = nextDraftRevision(session.intentRevision);
  }
  session.write = (session.write ?? Promise.resolve())
    .then(async () => {
      await session.load;
      if (!session.loaded || session.invalidated) {
        return;
      }
      const questionDrafts = snapshot(session);
      const signature = JSON.stringify(questionDrafts);
      if (signature === session.saved) {
        session.attempted = undefined;
        return;
      }
      if (signature === session.attempted) {
        return;
      }
      session.attempted = signature;
      const revision = nextDraftRevision(session.revision);
      const writeId = `question:${crypto.randomUUID()}`;
      const owner = await loadDurableComposerStore();
      if (session.invalidated) {
        return;
      }
      const result = await owner.writeDurableComposerDraft(
        session.scope,
        { revision, text: "", attachments: [], questionDrafts },
        { expectedRevision: session.revision, expectedWriteId: session.writeId, writeId },
      );
      if (result.status === "persisted") {
        session.revision = revision;
        session.writeId = writeId;
        session.saved = signature;
        session.error = undefined;
      } else {
        session.error = result.status === "conflict" ? "conflict" : "storage";
      }
      session.onChange();
    })
    .catch(() => {
      session.error = "storage";
      session.onChange();
    });
}
