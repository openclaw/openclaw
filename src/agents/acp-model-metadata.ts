const gemini4Metadata = {
  contextWindow: 1_048_576,
  contextWindowSource: "synthetic",
  reasoning: true,
} as const;

export function resolveAcpModelMetadata(provider: string, model: string) {
  return provider === "acp-antigravity" && /^gemini-4-(?:argon|carbon|hydrogen|neon)$/.test(model)
    ? gemini4Metadata
    : undefined;
}
