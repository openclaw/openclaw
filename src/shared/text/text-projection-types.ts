export type TextProjection = { text: string; delta: string | null };
export type TextProjectionUpdate = TextProjection & {
  retained?: { prefix: string; tail: string };
};
export type TextProjector = ((input: TextProjectionUpdate) => TextProjectionUpdate) & {
  canReplaceFrom?: (start: number) => boolean;
};
