export type CodexInferenceThreadQualification = Readonly<{
  assertCurrent: () => void;
  hasProvider: (provider: string) => boolean;
}>;
