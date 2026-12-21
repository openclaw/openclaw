import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

export type GroupActivationMode = "mention" | "always";

export function normalizeGroupActivation(raw?: string | null): GroupActivationMode | undefined {
  const value = normalizeOptionalLowercaseString(raw);
  return value === "mention" || value === "always" ? value : undefined;
}

export function matchActivationCommand(raw?: string) {
  return raw
    ?.trim()
    .replace(/^\/activation\s*:(.*)$/i, "/activation $1")
    .match(/^\/activation(?:\s+([a-zA-Z]+))?\s*$/i);
}

export function parseActivationCommand(raw?: string): {
  hasCommand: boolean;
  mode?: GroupActivationMode;
} {
  const match = matchActivationCommand(raw);
  if (!match) {
    return { hasCommand: false };
  }
  return { hasCommand: true, mode: normalizeGroupActivation(match[1]) };
}
