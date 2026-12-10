const MINIMAX_H3_DURATIONS_4_TO_15 = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
const MINIMAX_H3_DURATIONS_5_TO_15 = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;

export type MinimaxH3ModelSpec = {
  resolutions: readonly string[];
  durations: readonly number[];
  supportsAdaptiveReferenceRatio: boolean;
};

const MINIMAX_H3_MODEL_SPECS: Readonly<Record<string, MinimaxH3ModelSpec>> = {
  "MiniMax-H3": {
    resolutions: ["768P", "2K"],
    durations: MINIMAX_H3_DURATIONS_4_TO_15,
    supportsAdaptiveReferenceRatio: true,
  },
  "MiniMax-H3-Highspeed": {
    resolutions: ["480P", "768P"],
    durations: MINIMAX_H3_DURATIONS_4_TO_15,
    supportsAdaptiveReferenceRatio: true,
  },
  "MiniMax-H3-Lite": {
    resolutions: ["480P", "768P"],
    durations: MINIMAX_H3_DURATIONS_4_TO_15,
    supportsAdaptiveReferenceRatio: false,
  },
  "MiniMax-H3-Max": {
    resolutions: ["480P", "768P"],
    durations: MINIMAX_H3_DURATIONS_5_TO_15,
    supportsAdaptiveReferenceRatio: true,
  },
};
export const MINIMAX_H3_VIDEO_MODELS = Object.keys(MINIMAX_H3_MODEL_SPECS);

export const MINIMAX_MODEL_ALLOWED_DURATIONS: Readonly<Record<string, readonly number[]>> = {
  "MiniMax-Hailuo-2.3": [6, 10],
  "MiniMax-Hailuo-02": [6, 10],
  ...Object.fromEntries(
    Object.entries(MINIMAX_H3_MODEL_SPECS).map(([model, spec]) => [model, spec.durations]),
  ),
};

export function getMinimaxH3ModelSpec(model: string): MinimaxH3ModelSpec | undefined {
  return Object.hasOwn(MINIMAX_H3_MODEL_SPECS, model) ? MINIMAX_H3_MODEL_SPECS[model] : undefined;
}
