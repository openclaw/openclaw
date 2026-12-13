import { canonicalizeBase64 } from "openclaw/plugin-sdk/realtime-voice-provider";

export function toStandardGoogleProviderBase64(value: string): string | undefined {
  const usesStandardAlphabet = value.includes("+") || value.includes("/");
  const usesUrlSafeAlphabet = value.includes("-") || value.includes("_");
  if (usesStandardAlphabet && usesUrlSafeAlphabet) {
    return undefined;
  }
  return usesUrlSafeAlphabet
    ? value.replace(/[-_]/g, (symbol) => (symbol === "-" ? "+" : "/"))
    : value;
}

export function canonicalizeGoogleProviderBase64(value: string): string | undefined {
  const standard = toStandardGoogleProviderBase64(value);
  return standard === undefined ? undefined : canonicalizeBase64(standard);
}
