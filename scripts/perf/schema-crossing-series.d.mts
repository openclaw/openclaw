export declare function readSchemaCrossingOutcomes(root: string): Array<{
  agent: string;
  schema: number;
  counts: Record<"session_nodes" | "session_windows" | "transcript_events", number>;
  contentSha256: string;
}>;
