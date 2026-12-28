import { createChangeListeners } from "../../../src/shared/listeners.js";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import type { buildLocalUserMessage } from "../pages/chat/user-message-content.ts";
import type { CreationComposer } from "../pages/new-session/creation-composer.ts";

type RetainedMessage = NonNullable<ReturnType<typeof buildLocalUserMessage>>;

export type ChatSubmissionOrder = {
  sequence: number;
  afterKey: string | null;
  targetRunId?: string;
};

type Submission = {
  message: RetainedMessage;
  pendingRunId: string;
  sessionKey: string;
  owner: object;
} & (
  | { kind: "initial"; sessionId?: string; attemptStartedAt?: number }
  | {
      kind: "delivered";
      deliveryKey: string;
      agentId?: string;
      sessionId?: string;
      requestOrder?: ChatSubmissionOrder;
    }
);
type RetainedInitialSubmission = Omit<Extract<Submission, { kind: "initial" }>, "message"> &
  ({ pending: true; message: RetainedMessage } | { pending: false; message: null });
export type RetainedChatSubmission =
  | RetainedInitialSubmission
  | (Extract<Submission, { kind: "delivered" }> & { pending: boolean });

export function retireInitialChatSubmission(submission: RetainedInitialSubmission): void {
  Object.assign(submission, { pending: false, message: null });
}

export type PendingChatCreateDraft = Readonly<{
  close: () => void;
  unmounted: () => void;
  focus: { current?: () => void; mount: () => boolean };
}>;

type PendingChatCreate = Readonly<{
  creation: Readonly<{ sessionKey: string; admitted: boolean }>;
  message: RetainedMessage | null;
  canDisplay: () => boolean;
  composer?: CreationComposer;
  displayName?: string;
  avatarUrl?: string;
  category?: string;
  failure?: Readonly<{ error: string; retry: () => void }>;
  draft?: PendingChatCreateDraft;
}>;
type AcceptedChatCreate = Omit<PendingChatCreate, "message" | "composer" | "draft">;

export type ApplicationChatSubmissions = ReturnType<typeof createChatSubmissions>;
export function createChatSubmissions() {
  let nextOrder = 0;
  const initial = new Map<string, RetainedChatSubmission>();
  let pendingCreate: PendingChatCreate | undefined;
  let acceptedCreate: AcceptedChatCreate | undefined;
  const backgroundCreates = new Map<string, PendingChatCreate>();
  const readCreateFor = (sessionKey: string) => {
    const pending =
      pendingCreate?.creation.sessionKey === sessionKey
        ? pendingCreate
        : backgroundCreates.get(sessionKey);
    return pending?.canDisplay() ? pending : undefined;
  };
  const createListeners = createChangeListeners();
  const setPendingCreate = (pending: typeof pendingCreate) => {
    pendingCreate = pending;
    createListeners.publish();
  };
  let delivered = new WeakMap<object, Map<string, RetainedChatSubmission>>();
  const initialKey = (sessionKey: string) =>
    [...initial.keys()].find((key) => areUiSessionKeysEquivalent(key, sessionKey));
  const readInitial = (sessionKey: string, owner: object | null, sessionId?: string | null) => {
    const entry = initial.get(initialKey(sessionKey) ?? "");
    return entry?.kind === "initial" &&
      entry.owner === owner &&
      (!entry.sessionId || !sessionId || entry.sessionId === sessionId)
      ? entry
      : null;
  };
  const retain = (submission: Submission | null): RetainedChatSubmission | undefined => {
    if (!submission) {
      return undefined;
    }
    const isInitial = submission.kind === "initial";
    const entries = isInitial
      ? initial
      : (delivered.get(submission.owner) ?? new Map<string, RetainedChatSubmission>());
    const key = isInitial
      ? (initialKey(submission.sessionKey) ?? submission.sessionKey)
      : submission.deliveryKey;
    const previous = entries.get(key);
    if (
      isInitial &&
      previous?.kind === "initial" &&
      previous.owner === submission.owner &&
      previous.pendingRunId === submission.pendingRunId
    ) {
      return previous;
    }
    if (!isInitial) {
      delivered.set(submission.owner, entries);
    }
    const retained: RetainedChatSubmission = { ...submission, pending: true };
    entries.delete(key);
    entries.set(key, retained);
    const limit = isInitial ? 32 : 64;
    if (entries.size > limit) {
      entries.delete(entries.keys().next().value!);
    }
    return retained;
  };
  return {
    retain,
    reserveOrder: (afterKey: string | null, targetRunId?: string): ChatSubmissionOrder => ({
      sequence: nextOrder++,
      afterKey,
      targetRunId,
    }),
    beginCreate: (pending: PendingChatCreate) => {
      if (pendingCreate && pendingCreate.composer?.canRecover()) {
        backgroundCreates.set(pendingCreate.creation.sessionKey, pendingCreate);
      }
      setPendingCreate(pending);
      return () => {
        if (pendingCreate === pending) {
          setPendingCreate(undefined);
        }
        const key = pending.creation.sessionKey;
        if (backgroundCreates.get(key) === pending) {
          backgroundCreates.delete(key);
          createListeners.publish();
        }
      };
    },
    retargetCreate: (creation: { sessionKey: string; admitted: boolean }, sessionKey: string) => {
      const previousKey = creation.sessionKey;
      const background = backgroundCreates.get(previousKey);
      creation.sessionKey = sessionKey;
      if (background?.creation === creation) {
        backgroundCreates.delete(previousKey);
        backgroundCreates.set(sessionKey, background);
      }
      createListeners.publish();
    },
    beginBackgroundCreate: (pending: PendingChatCreate) => {
      const key = pending.creation.sessionKey;
      let current = pending;
      backgroundCreates.set(key, current);
      createListeners.publish();
      const owns = () => backgroundCreates.get(key) === current;
      return {
        update: (next: PendingChatCreate) => {
          if (owns()) {
            current = next;
            backgroundCreates.set(key, next);
            createListeners.publish();
          }
        },
        clear: () => {
          if (owns()) {
            backgroundCreates.delete(key);
            createListeners.publish();
          }
        },
      };
    },
    get creation(): Readonly<{ sessionKey: string; admitted: boolean }> | undefined {
      return pendingCreate?.creation;
    },
    get creating(): boolean {
      return (
        pendingCreate?.creation.admitted === false ||
        [...backgroundCreates.values()].some((pending) => !pending.draft)
      );
    },
    creationFor: (sessionKey: string) =>
      pendingCreate?.creation.sessionKey === sessionKey
        ? pendingCreate.creation
        : readCreateFor(sessionKey)?.creation,
    readCreateFor,
    readCreate: () => (pendingCreate?.canDisplay() ? pendingCreate : undefined),
    acceptCreate: (accepted: AcceptedChatCreate) => {
      acceptedCreate = accepted;
      createListeners.publish();
    },
    readAcceptedCreate: () => (acceptedCreate?.canDisplay() ? acceptedCreate : undefined),
    retireAcceptedCreate: () => {
      if (acceptedCreate) {
        acceptedCreate = undefined;
        createListeners.publish();
      }
    },
    readCreateMessage: (sessionKey: string) => readCreateFor(sessionKey)?.message ?? null,
    readCreateComposer: (sessionKey: string) => readCreateFor(sessionKey)?.composer,
    readSessionSetupComposer: (sessionKey: string) => {
      const pending =
        pendingCreate?.creation.sessionKey === sessionKey
          ? pendingCreate
          : backgroundCreates.get(sessionKey);
      const composer = pending?.composer;
      return pending?.creation.admitted &&
        composer?.acceptedSessionKey === sessionKey &&
        composer.canDisplay()
        ? composer
        : undefined;
    },
    subscribeCreate: createListeners.subscribe,
    notifyCreate: createListeners.publish,
    readInitial,
    observeInitialSession: (sessionKey: string, owner: object | null, sessionId: string | null) => {
      const submission = readInitial(sessionKey, owner);
      if (!submission?.pending || !sessionId) {
        return;
      }
      if (submission.sessionId && submission.sessionId !== sessionId) {
        retireInitialChatSubmission(submission);
      } else {
        submission.sessionId = sessionId;
      }
    },
    readDelivered: (key: string, owner: object) => delivered.get(owner)?.get(key),
    clear: () => {
      initial.clear();
      delivered = new WeakMap();
      acceptedCreate = undefined;
      backgroundCreates.clear();
      setPendingCreate(undefined);
    },
  };
}
