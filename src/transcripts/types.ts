import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type {
  TranscriptsGetResult,
  TranscriptSessionSummary,
  TranscriptUtterance as TranscriptUtteranceWire,
} from "../../packages/gateway-protocol/src/schema/transcripts.js";

export type TranscriptSourceKind = NonNullable<TranscriptSessionSummary["source"]["kind"]>;

export type TranscriptSourceLocator = SchemaContract<TranscriptSessionSummary["source"]> & {
  [key: string]: string | undefined;
};

export type TranscriptParticipant = {
  id?: string;
  label: string;
};

export type TranscriptUtterance = SchemaContract<
  Omit<TranscriptUtteranceWire, "sequence" | "speakerId" | "speakerLabel">
> & {
  sessionId?: string;
  speaker?: TranscriptParticipant;
  metadata?: Record<string, unknown>;
};

export type TranscriptSessionDescriptor = SchemaContract<
  Pick<TranscriptSessionSummary, "sessionId" | "title" | "startedAt" | "stoppedAt">
> & {
  source: TranscriptSourceLocator;
  metadata?: Record<string, unknown>;
};

type TranscriptSummaryWire = NonNullable<TranscriptsGetResult["summary"]>;

export type TranscriptsSummary = SchemaContract<
  Omit<TranscriptSummaryWire, "markdown" | "source">
> & {
  sessionId: string;
  title: string;
  source: NonNullable<TranscriptSummaryWire["source"]>;
  transcript: string[];
};
