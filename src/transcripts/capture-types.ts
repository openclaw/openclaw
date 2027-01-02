import type { createTranscriptCaptureAppends } from "./capture-appends.js";
import type { TranscriptSourceProvider } from "./provider-types.js";
import type {
  TranscriptSessionDescriptor,
  TranscriptSourceLocator,
  TranscriptsSummary,
} from "./types.js";

type TranscriptCaptureSummary = {
  summary: TranscriptsSummary;
  intendedSummaryPath: string;
};

export type ActiveTranscriptsSession = {
  appends: ReturnType<typeof createTranscriptCaptureAppends>;
  directCapture?: { stateDir: string; drain: () => Promise<void> };
  abortStartup?: () => void;
  providerStopping?: Promise<string | undefined>;
  session: TranscriptSessionDescriptor;
  providerId: string;
  stopProvider: NonNullable<TranscriptSourceProvider["stop"]>;
  releaseProvider: () => Promise<void>;
  configuredSource?: Readonly<
    Pick<TranscriptSourceLocator, "providerId" | "accountId" | "guildId" | "channelId"> & {
      meetingUrl: boolean;
    }
  >;
  lifecycleToken?: symbol;
  stopping?: true;
  cleanupPending?: true;
  phase: "starting" | "active" | "terminal" | "failed";
  summaryUpdates?: { start(): void; stop(): Promise<void> };
  finalization?: {
    persisted: Promise<TranscriptCaptureSummary>;
    released: Promise<TranscriptCaptureSummary>;
  };
};
