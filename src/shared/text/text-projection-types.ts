export type TextProjection = { text: string; delta: string | null };
export type TextProjectionUpdate = TextProjection & {
  retained?: { prefix: string; tail: string };
};
export type TextProjectionEvictionState = {
  /** Protected runtime-context nesting depth already open at the start of the input. */
  runtimeContextDepth?: number;
};
export type TextProjectionEvictionPrefix = {
  prefix: string;
  /** Position of the retained syntax anchor in the stage's input stream. */
  order?: number;
  /** Parser state that cannot be represented by bounded replay text. */
  state?: TextProjectionEvictionState;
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
