export const COLLECTOR_CONTINUATION_REFUSAL =
  "Collector children (spawned with collect=true) are one-shot: they accept no steering or follow-up input, including after they finish or time out. Collect the result with agents_wait by passing the spawn receipt's runId in ids. To continue the work, start a new child with sessions_spawn that includes the context it needs: give it a larger runTimeoutSeconds if the previous child timed out, and omit collect if the work needs follow-up turns.";

export class CollectorContinuationError extends Error {
  constructor() {
    super(COLLECTOR_CONTINUATION_REFUSAL);
    this.name = "CollectorContinuationError";
  }
}
