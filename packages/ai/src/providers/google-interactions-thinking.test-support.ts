export const googleInteractionsThinkingCases = [
  {
    modelId: "gemini-2.5-flash",
    reasoning: "low" as const,
    expected: { thinking_level: "low", thinking_summaries: "auto" },
  },
  {
    modelId: "gemini-2.5-flash",
    reasoning: "xhigh" as const,
    expected: { thinking_level: "high", thinking_summaries: "auto" },
  },
  {
    modelId: "gemini-2.5-flash",
    reasoning: "max" as const,
    expected: { thinking_level: "high", thinking_summaries: "auto" },
  },
  {
    modelId: "gemini-3-flash-preview",
    reasoning: "off" as const,
    expected: { thinking_level: "minimal", thinking_summaries: "none" },
  },
  {
    modelId: "gemini-3-flash-preview",
    reasoning: "adaptive" as never,
    expected: { thinking_level: "medium", thinking_summaries: "auto" },
  },
  {
    modelId: "gemini-4-carbon",
    reasoning: "adaptive" as never,
    expected: { thinking_level: "medium", thinking_summaries: "auto" },
  },
  {
    modelId: "gemini-2.5-flash",
    reasoning: "adaptive" as never,
    expected: { thinking_summaries: "auto" },
  },
];
