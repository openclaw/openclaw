export type ProfileSource = readonly [
  exportStem: string,
  source: string,
  defaults?:
    | { provider: string; model: string }
    | { provider: string; classId: string; fallback: "cacheRetention" | "defaultThinkingLevel" }
    | { provider: string; task: "speech-synthesis" }
    | { provider: string; task: "transcription"; classId: string },
];

export function generateModelProfileModules(
  sources?: readonly ProfileSource[],
): Promise<Map<string, string>>;
