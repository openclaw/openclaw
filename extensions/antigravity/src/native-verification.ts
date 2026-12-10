import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function googleAccountsUrl(value: string) {
  const url = value.length <= 8192 ? URL.parse(value) : null;
  return url?.origin === "https://accounts.google.com" &&
    !url.username &&
    !url.password &&
    !url.hash
    ? url
    : undefined;
}

export function readAgyVerificationFrame(candidate: unknown) {
  if (
    !isRecord(candidate) ||
    candidate.event !== "result" ||
    !isRecord(candidate.result) ||
    typeof candidate.result.status !== "string" ||
    candidate.result.status === "SUCCESS"
  ) {
    return undefined;
  }
  const { result } = candidate;
  const parts = [
    isRecord(result.error) ? result.error.message : result.error,
    result.message,
    result.response,
  ].filter((part): part is string => typeof part === "string");
  if (
    !parts.some((part) =>
      /\b(?:verify your account(?: in your browser)? to continue|verify your identity)\b/iu.test(
        part,
      ),
    )
  ) {
    return undefined;
  }
  const links = new Set(
    parts.flatMap((part) =>
      [...part.matchAll(/\bhttps?:\/\/[^\s<>"'\x60]+/giu)].map(([url]) =>
        url.replace(/[),.\]]+$/u, ""),
      ),
    ),
  );
  const [link] = links;
  return { action: links.size === 1 && link ? googleAccountsUrl(link)?.href : undefined };
}

export class AgyVerificationRequired extends Error {
  constructor(readonly action?: string) {
    super(
      "Google Antigravity is signed in but needs account verification. Open Google Antigravity to finish verification.",
    );
  }
}
