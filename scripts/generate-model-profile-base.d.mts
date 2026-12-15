export type ProfileSource = readonly [
  exportStem: string,
  source: string,
  defaults?:
    | { provider: string; model: string }
    | { provider: string; task: "speech-synthesis" }
    | { provider: string; task: "transcription"; classId: string; segmentation?: "endpointing" }
    | { provider: string; task: "realtime"; classId: string; mode: "conversation" },
];

export function generateModelProfileModules(
  sources?: readonly ProfileSource[],
): Promise<Map<string, string>>;
