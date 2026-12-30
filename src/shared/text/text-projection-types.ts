export type TextProjection = { text: string; delta: string | null };
export type TextProjectionUpdate = TextProjection & {
  retained?: { prefix: string; tail: string };
};
export type TextProjectionEvictionPrefix = {
  prefix: string;
  /** Position of the retained syntax anchor in the stage's input stream. */
  order?: number;
};
export type TextProjector = ((
  input: TextProjectionUpdate,
  sourceIsAppend?: boolean,
) => TextProjectionUpdate) & {
  canReplaceFrom?: (start: number) => boolean;
  getEvictionPrefix?: () => TextProjectionEvictionPrefix | string | undefined;
};
export type TextProjectionAppendOptions = {
  sourceIsAppend?: boolean;
};
