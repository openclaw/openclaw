export type AgentRunDelegatedAuthority = Readonly<{
  operationalRunInstance: Readonly<{ instanceId: string; runId: string }>;
  lifecycleGeneration: string;
  claimId: string;
}>;
