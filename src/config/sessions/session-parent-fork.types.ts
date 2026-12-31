import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import type { ParentForkSourceTranscript } from "./session-accessor.sqlite-parent-fork.js";
import type {
  ForkSessionEntryFromParentTargetParams,
  ForkSessionEntryFromParentTargetResult,
  ForkSessionFromParentTranscriptParams,
  ForkSessionFromParentTranscriptResult,
  SessionParentForkDecision,
} from "./session-accessor.types.js";
import type { SessionEntryPatchReceipt } from "./session-entry-patch.types.js";
import type { SessionMessageCutIntent } from "./session-message-cut.types.js";
import type { SessionEntry } from "./types.js";

export type ParentForkEntryPatch = {
  preserveVisibility?: boolean;
  skipExisting?: boolean;
  skipped?: Partial<SessionEntry>;
  forked?: Partial<SessionEntry>;
};
export type ParentForkTailOptions = {
  forkFrom?: "last-completed";
  fromContext?: boolean;
  maxTokens?: number;
  checkSelectedHistory?: boolean;
};
export type ParentForkEntryParams = Omit<ForkSessionEntryFromParentTargetParams, "commitGuard"> & {
  contextOnly?: boolean;
};
export type ParentForkEntryPreparation = {
  parentEntry?: SessionEntry;
  base?: SessionEntry;
};
export type PreparedSharedFork = NonNullable<
  ReturnType<typeof import("./session-shared-fork-plan.js").prepareSharedSessionFork>
> & { targetSessionId: string };
export type ParentForkCommit = { shared?: PreparedSharedFork } & (
  | {
      kind: "entry";
      agentId: string;
      params: ParentForkEntryParams;
      patch?: ParentForkEntryPatch;
      cliForkProviders?: readonly string[];
    }
  | {
      kind: "transcript";
      agentId: string;
      params: Omit<ForkSessionFromParentTranscriptParams, "commitGuard">;
      source?: ParentForkSourceTranscript | null;
      parentSessionFile?: string;
    }
);
export type ParentForkCandidate = {
  kind: "session-parent-fork";
  result: ForkSessionEntryFromParentTargetResult | ForkSessionFromParentTranscriptResult;
  publication?: SessionEntryReplacementPublication;
};

type SharedMessageCutPath = ReturnType<
  typeof import("./session-shared-fork-plan.js").readSharedMessageCutPath
>;

export type SessionForkMessageCutCommit = {
  agentId: string;
  intent: SessionMessageCutIntent & { mode: "fork" };
  sourceRepositoryWorkspaceId?: string;
  sharedPath?: SharedMessageCutPath;
};

export type SharedParentForkLimit = { parentEntry: SessionEntry; maxTokens?: number };

export type SharedParentForkRequest = Parameters<
  typeof import("./session-shared-fork-plan.js").prepareSharedSessionFork
>[1] & { limit?: SharedParentForkLimit };

export type SessionForkPlanRequest =
  | { parent: SharedParentForkRequest }
  | { message: { sessionId: string; entryId: string } };
export type SessionForkPlan = {
  parent?: ReturnType<typeof import("./session-shared-fork-plan.js").readSharedParentFork>;
  message?: SharedMessageCutPath;
};

export type SessionForkOperations = {
  "session.parentFork.prepare": {
    input: ParentForkEntryParams;
    output: ParentForkEntryPreparation;
  };
  "session.parentFork.source": {
    input: ParentForkTailOptions & {
      sessionId: string;
      decideFor?: SessionEntry;
      contextOnly?: boolean;
    };
    output:
      | ParentForkSourceTranscript
      | SessionParentForkDecision
      | { waitForIndex: boolean }
      | null;
  };
  "session.parentFork.commit": { input: ParentForkCommit; output: SessionEntryPatchReceipt };
  "session.messageCut.fork": {
    input: SessionForkMessageCutCommit;
    output: ReturnType<
      typeof import("./session-message-cut.worker.js").commitSessionForkMessageCut
    >;
  };
};
