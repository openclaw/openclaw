import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { ConversationRef, SessionBindingRecord } from "./session-binding.types.js";

export const nativeSessionBindingSelection = Symbol.for("openclaw.sessionBinding.nativeSelection");

export const nativeSessionBindingListBySessions = Symbol.for(
  "openclaw.sessionBinding.nativeListBySessions",
);

export const nativeSessionBindingInspection = Symbol.for(
  "openclaw.sessionBinding.nativeInspection",
);

export type NativeSessionBindingReads = {
  [nativeSessionBindingSelection]?: (
    refs: readonly ConversationRef[],
  ) => Promise<ReadonlyArray<SessionBindingRecord | null>>;
  [nativeSessionBindingListBySessions]?: (
    targetSessionKeys: readonly string[],
    context: OpenClawStateWorkerContext,
  ) => Promise<SessionBindingRecord[][]>;
  [nativeSessionBindingInspection]?: {
    capture(ref: ConversationRef): ConversationRef | null;
    assertCurrent(): void;
  };
};

export const expectedCurrentSessionBinding = Symbol.for("openclaw.sessionBinding.expectedCurrent");
export type CurrentSessionBindingExpectation = {
  [expectedCurrentSessionBinding]?: SessionBindingRecord | null;
};
