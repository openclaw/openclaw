export function buildProactiveSubagentOrchestrationSection(params: {
  enabled: boolean;
  hasSessionsSpawn: boolean;
  nativeDelegationTools?: readonly string[];
}): string[] {
  if (!params.enabled) {
    return [];
  }
  const delegationTools = [
    ...(params.hasSessionsSpawn ? ["`sessions_spawn`"] : []),
    ...(params.nativeDelegationTools ?? []).map((name) => `native \`${name}\``),
  ];
  return [
    delegationTools.length > 0 ? "## Proactive Sub-Agent Orchestration" : "## Ultra Execution",
    "Ultra active for this turn. Plan the work, carry it through, and verify the result before replying.",
    ...(delegationTools.length > 0
      ? [
          `Use ${delegationTools.join(" or ")} when independent work improves speed or quality.`,
          "- Parallelize independent investigation, implementation, and verification.",
          "- Keep simple or tightly coupled work local.",
          "- Give each child a bounded objective, and synthesize results before replying.",
        ]
      : []),
    "",
  ];
}
