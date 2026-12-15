import type {
  EmbeddedRunAttemptParamsV3,
  setActiveEmbeddedRun,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ToolGrantOptions } from "openclaw/plugin-sdk/agent-harness-tool-runtime";

export type ExecResultOccurrences = readonly { id: string; length: number; unsteered?: true }[];

export type CodexRunAttemptParams = EmbeddedRunAttemptParamsV3 &
  ToolGrantOptions & {
    execResults?: {
      registerReceipts: (
        injection: NonNullable<Parameters<typeof setActiveEmbeddedRun>[1]["messageInjectionV2"]>,
      ) => void;
      readOccurrences: (provenance: unknown) => ExecResultOccurrences | undefined;
    };
  };
