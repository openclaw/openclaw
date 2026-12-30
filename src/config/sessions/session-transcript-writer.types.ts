import type { SessionSourceAssertion } from "./session-source-authority.js";

export type SessionTranscriptWriterFence = Readonly<{
  expectedLifecycleRevision: string | undefined;
  expectedWriterRunId: string;
}>;

export type InitialSessionTranscriptWriter = Readonly<{
  writerRunId: string;
  committedFence: SessionTranscriptWriterFence | undefined;
  assertActive: SessionSourceAssertion;
  recordCommitted: (fence: SessionTranscriptWriterFence) => void;
  withTranscriptWrite: <T>(run: () => Promise<T> | T) => Promise<T>;
}>;
