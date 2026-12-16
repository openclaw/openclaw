import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { readStringField } from "@openclaw/normalization-core/record-coerce";
import { isDevicePairingJoinCode } from "../pairing/join-code.js";
import type { RedactPattern } from "./redact-pattern-runtime.js";

function pairingPattern(
  pattern: RegExp,
  select: (candidate: RegExpMatchArray) => string | null,
  replacement = "***",
): RedactPattern {
  return {
    source: pattern.source,
    *exec(input) {
      for (const candidate of input.matchAll(pattern)) {
        let match: string | null;
        try {
          match = select(candidate);
        } catch {
          continue;
        }
        if (match) {
          yield {
            match,
            groups: [],
            input,
            offset: candidate.index! + candidate[0].lastIndexOf(match),
            replacement,
          };
        }
      }
    },
  };
}

function selectSetupCode(candidate: RegExpMatchArray): string | null {
  const code = candidate[0];
  const payload = safeParseJsonRecord(atob(code.replaceAll("-", "+").replaceAll("_", "/")));
  return /^wss?:\/\//u.test(readStringField(payload, "url") ?? "") &&
    readStringField(payload, "bootstrapToken")
    ? code
    : null;
}

function selectJoinCode(candidate: RegExpMatchArray): string | null {
  // Normalize the URL before recognizing its terminal bearer segment. Closing
  // prose punctuation is not part of the emitted URL.
  const code = new URL(candidate[0].replace(/[.,;:!)\]}]+$/u, "")).pathname.match(
    /\/j\/([^/]+)$/u,
  )?.[1];
  return code && isDevicePairingJoinCode(code) ? code : null;
}

// These are recognized bearer formats emitted by the pairing owners. Keep this
// module browser-safe: the Control UI uses the same default redaction patterns.
export const PAIRING_REDACT_PATTERNS: readonly RedactPattern[] = [
  pairingPattern(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+/gu, selectSetupCode),
  // Stop before query/fragment text so a repeated code cannot move the mask.
  pairingPattern(/https?:\/\/[^\s"'<>\\?#]+/gu, selectJoinCode),
  String.raw`/[#?&]bootstrapToken=([^&#\s"'<>]+)/g`,
  // Older file logs contain the complete terminal image, even when their display
  // message is truncated. Remove the image at egress as well as the setup code.
  pairingPattern(
    // oxlint-disable-next-line eslint/no-control-regex -- Historical terminal output can color the Setup code label.
    /Scan this with the OpenClaw mobile app \(Onboarding -> Scan QR\)\.\r?\n\r?\n([\s\S]*?)(?=\r?\n\r?\n(?:\x1b\[[0-9;]*m)*Setup code:|$)/gu,
    (candidate) => (/[▀▄█]/u.test(candidate[1]!) ? candidate[1]! : null),
    "[redacted pairing QR]",
  ),
];
