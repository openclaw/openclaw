import type { OpenClawConfig } from "./openclaw-runtime-config.js";
import type { MemorySessionKind } from "./types.js";

type SessionTranscriptCorpusArtifactKind =
  | "active-session"
  | "retained-session"
  | "archive-artifact";

export type SessionTranscriptCorpusOptions = {
  config?: OpenClawConfig;
  includeRetainedSqlite?: boolean;
  includeContentRevision?: boolean;
  readOnly?: boolean;
  target?: { sessionId: string; artifactPath?: string };
};

export type SessionTranscriptCorpusEntry = {
  agentId: string;
  sessionFile: string;
  sessionId: string;
  contentRevision?: string;
  artifactKind: SessionTranscriptCorpusArtifactKind;
  sessionKey?: string;
  pluginOwnerId?: string;
  storePath?: string;
  transcriptSource?: "sqlite";
  updatedAtMs?: number;
  generatedByDreamingNarrative?: boolean;
  generatedByCronRun?: boolean;
  sessionKind?: MemorySessionKind;
};

export type SessionTranscriptCorpusScope = {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  normalizedAgentId: string;
  storePath: string;
  isSharedFixedStore: boolean;
  artifactDirs: string[];
};

export type SessionTranscriptCorpusArtifact = { path: string; contentRevision?: string };
