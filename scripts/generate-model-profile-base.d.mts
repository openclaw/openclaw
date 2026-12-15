export type ProfileSource = readonly [
  exportStem: string,
  source: string,
  defaults?:
    | { provider: string; model: string | readonly string[] }
    | { provider: string; classId: string; fallback: "cacheRetention" | "defaultThinkingLevel" }
    | {
        provider: string;
        task: "speech-synthesis";
        classId?: string;
        speed?: readonly [number, number];
      }
    | { provider: string; task: "transcription"; classId: string; segmentation?: "endpointing" }
    | { provider: string; task: "realtime"; classId: string; mode: "conversation" },
];

export function generateModelProfileModules(
  sources?: readonly ProfileSource[],
): Promise<Map<string, string>>;
