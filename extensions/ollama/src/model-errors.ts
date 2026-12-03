export function formatOllamaModelPullHint(modelId: string): string {
  return `Run \`ollama pull ${modelId}\` on the configured Ollama host.`;
}
