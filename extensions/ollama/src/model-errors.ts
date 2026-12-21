export function formatOllamaModelPullHint(modelId: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/u.test(modelId)
    ? `Run \`ollama pull ${modelId}\` on the configured Ollama host.`
    : "Pull the model on the configured Ollama host.";
}
