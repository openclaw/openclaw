/**
 * Compact model names for chips, controls and picker rows that already show who made the model.
 *
 * Beside the OpenAI mark, "GPT-6.2 Astra" reads as "6.2 Astra"; beside Anthropic's, "Claude Opus 5.5"
 * reads as "Opus 5.5". Only the visible text changes: ids, selection, search and accessible names
 * keep the full name. iOS, macOS and Android implement the same rule; all of them run the cases in
 * apps/shared/OpenClawKit/Tests/OpenClawKitTests/Fixtures/model-compact-names.json.
 */

/**
 * Makers whose own mark or labeled group stands for the model family their names start with. A router
 * or host is never a key here, so its mark cannot drop the family of a model someone else made.
 */
const MAKER_FAMILIES: Readonly<Record<string, string>> = {
  anthropic: "claude",
  google: "gemini",
  openai: "gpt",
};

/** Tier and release words. Without a model name next to them, a version and a tier name nothing. */
const GENERIC_WORDS = new Set([
  "alpha",
  "base",
  "beta",
  "chat",
  "exp",
  "experimental",
  "fast",
  "fastest",
  "flash",
  "high",
  "highspeed",
  "instruct",
  "large",
  "latest",
  "lite",
  "low",
  "max",
  "medium",
  "micro",
  "mini",
  "nano",
  "plus",
  "preview",
  "pro",
  "reasoning",
  "small",
  "stable",
  "thinking",
  "tiny",
  "turbo",
  "ultra",
  "vision",
]);

const squash = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * The name without its family word when `maker` is the visible maker and the rest still names a model.
 * `maker` is the provider whose mark or group heading sits beside the name; omit it when none does.
 */
export function compactModelName(name: string, modelId: string, maker: string | undefined): string {
  // "Claude Opus 5.5 · anthropic": detail added to tell apart equal names stays as it is.
  const [full = "", ...detail] = name.trim().split(" · ");
  const compact = compactName(full, modelId, maker);
  return [compact, ...detail].join(" · ");
}

function compactName(full: string, modelId: string, maker: string | undefined): string {
  const family = maker ? MAKER_FAMILIES[maker.trim().toLowerCase()] : undefined;
  if (!family) {
    return full;
  }
  // "GPT-6.2 Astra" glues the version to the family; "GPT-OSS" is a different family.
  const match = new RegExp(`^${family}(?:\\s+|-(?=\\d))(.+)$`, "iu").exec(full);
  if (!match) {
    return full;
  }
  // Only a catalog name that spells its own id drops a word. A custom name stays as written.
  const spelled = squash(full);
  const id = squash(modelId.slice(modelId.lastIndexOf("/") + 1));
  if (id !== spelled && !(id.startsWith(spelled) && /^\d{6,}$/u.test(id.slice(spelled.length)))) {
    return full;
  }
  const rest = match[1]!.trim();
  const namesModel = rest
    .split(/\s+/u)
    .some((word) => /^\p{L}{2,}$/u.test(word) && !GENERIC_WORDS.has(word.toLowerCase()));
  return namesModel ? rest : full;
}

export type CompactModelNameInput = { name: string; modelId: string; maker?: string };

/**
 * Compact names for choices shown together. A compact name that would match a different full name
 * on screen goes back to its full name; identical full names stay compact, and the caller's provider
 * detail tells them apart.
 */
export function compactModelNames(items: readonly CompactModelNameInput[]): string[] {
  const compact = items.map((item) => compactModelName(item.name, item.modelId, item.maker));
  const fullNamesByLabel = new Map<string, Set<string>>();
  items.forEach((item, index) => {
    for (const label of new Set([compact[index]!, item.name.trim()])) {
      const key = label.toLowerCase();
      const names = fullNamesByLabel.get(key) ?? new Set<string>();
      names.add(item.name.trim().toLowerCase());
      fullNamesByLabel.set(key, names);
    }
  });
  return compact.map((label, index) =>
    (fullNamesByLabel.get(label.toLowerCase())?.size ?? 0) > 1 ? items[index]!.name.trim() : label,
  );
}
