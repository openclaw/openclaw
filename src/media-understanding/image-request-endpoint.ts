export function supportsImageRequestEndpoint(api: string | null | undefined): boolean {
  return api === "ollama";
}
