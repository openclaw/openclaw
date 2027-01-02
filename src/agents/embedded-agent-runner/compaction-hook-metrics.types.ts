export type BeforeCompactionHookMetrics = {
  messageCountOriginal: number;
  tokenCountOriginal: number | undefined;
  messageCountBefore: number;
  tokenCountBefore: number | undefined;
};
