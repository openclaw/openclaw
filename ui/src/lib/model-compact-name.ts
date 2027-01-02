const MAKER_FAMILIES: ReadonlyMap<string, string> = new Map([
  ["anthropic", "claude"],
  ["google", "gemini"],
  ["openai", "gpt"],
]);

const squash = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export function compactModelName(name: string, modelId: string, maker: string | undefined): string {
  const [full = "", ...detail] = name.trim().split(" · ");
  const compact = compactName(full, modelId, maker);
  return [compact, ...detail].join(" · ");
}

function compactName(full: string, modelId: string, maker: string | undefined): string {
  const segments = modelId.toLowerCase().split("/");
  const family = maker
    ? (MAKER_FAMILIES.get(maker.trim().toLowerCase()) ?? MAKER_FAMILIES.get(segments.at(-2) ?? ""))
    : undefined;
  if (!family) {
    return full;
  }
  const match = new RegExp(`^${family}(?:\\s+|-(?=\\d))(.+)$`, "iu").exec(full);
  if (!match) {
    return full;
  }
  const spelled = squash(full);
  const id = squash(modelId.slice(modelId.lastIndexOf("/") + 1));
  if (id !== spelled && !(id.startsWith(spelled) && /^\d{6,}$/u.test(id.slice(spelled.length)))) {
    return full;
  }
  const rest = match[1]!.trim();
  return rest.split(/\s+/u).some((word) => /^\p{L}{2,}$/u.test(word)) ? rest : full;
}
