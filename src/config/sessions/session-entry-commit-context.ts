export type SessionEntryCommitContext = {
  readonly env: NodeJS.ProcessEnv;
  assertCurrent: () => void;
};
