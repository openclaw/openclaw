type Reasoning = NonNullable<
  NonNullable<import("agentprofiles").AgentProfileV2Chat["defaults"]>["reasoning"]
>;

export type ProfileSource = readonly [
  exportStem: string,
  source: string,
  binding?:
    | { selector: { classId: string } }
    | {
        selector: { canonicalModelId: string };
        route: { provider: string | readonly string[]; wireModelId: string };
      }
    | { provider: string; model: string | readonly string[]; scope?: "catalog" }
    | {
        provider: string;
        classId?: string;
        runtime?: "muse";
        canonicalModelId?: string | readonly string[];
        defaultThinkingLevels: readonly NonNullable<Reasoning["level"]>[];
        pluginOnly?: true;
      }
    | {
        provider: string | readonly string[];
        canonicalModelId: string | readonly string[];
        defaultThinkingLevels: readonly NonNullable<Reasoning["level"]>[];
        fallback: "defaultThinkingLevel";
        classId?: never;
        pluginOnly?: never;
      }
    | {
        provider: string;
        classId: string;
        fallback: "cacheRetention" | "defaultThinkingLevel";
        pluginOnly?: true;
      }
    | {
        provider: string;
        classId: string;
        fallback: "defaultMaxOutputTokens";
        pluginOnly: true;
      }
    | {
        provider: string;
        task: "speech-synthesis";
        voice?: false;
        wireModelId?: string;
        prompt?: true;
        classId?: string;
        speed?: readonly [number, number];
        language?: true;
        outputFormats?: readonly NonNullable<
          import("agentprofiles").AgentProfileV2Synthesis["outputFormat"]
        >[];
        target?: "host";
      }
    | {
        provider: string;
        task: "transcription";
        classId: string;
        mode?: never;
        segmentation?: "endpointing" | "commit-strategy" | "provider";
        inputAudio?: true;
      }
    | {
        provider: string;
        task: "transcription";
        classId: string;
        mode: "batch";
        segmentation?: never;
      }
    | {
        provider: string;
        task: "realtime";
        classId: string;
        mode: "delegation";
      }
    | {
        provider: string;
        task: "realtime";
        classId: string;
        mode: "conversation";
        audio?: "pcm16-mono";
        inputTranscriptionModel?: true;
        createResponse?: true;
        interruptResponse?: true;
      },
];

export function generateModelProfileModules(
  sources?: readonly ProfileSource[],
  options?: { compileHostRegistry?: boolean },
): Promise<Map<string, string>>;
