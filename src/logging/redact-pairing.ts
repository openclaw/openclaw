import {
  isDevicePairingJoinCode,
  parseDevicePairingJoinRequestPath,
} from "../pairing/join-code.js";
import type { RedactMatch, RedactPattern } from "./redact-pattern-runtime.js";

function* matchSetupCodes(input: string): Iterable<RedactMatch> {
  for (const candidate of input.matchAll(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+/gu)) {
    const code = candidate[0];
    let payload: unknown;
    try {
      payload = JSON.parse(atob(code.replaceAll("-", "+").replaceAll("_", "/")));
    } catch {
      continue;
    }
    if (
      typeof payload !== "object" ||
      payload === null ||
      !("url" in payload) ||
      typeof payload.url !== "string" ||
      !/^wss?:\/\//u.test(payload.url) ||
      !("bootstrapToken" in payload) ||
      typeof payload.bootstrapToken !== "string" ||
      !payload.bootstrapToken
    ) {
      continue;
    }
    yield { match: code, groups: [], input, offset: candidate.index, replacement: "***" };
  }
}

function* matchJoinUrls(input: string): Iterable<RedactMatch> {
  for (const candidate of input.matchAll(/https?:\/\/[^\s"'<>\\]+/gu)) {
    let url: URL;
    try {
      url = new URL(candidate[0]);
    } catch {
      continue;
    }
    const code = parseDevicePairingJoinRequestPath(url.pathname);
    if (code === null || !isDevicePairingJoinCode(code)) {
      continue;
    }
    const codeOffset = candidate[0].split(/[?#]/u, 1)[0]!.lastIndexOf(code);
    yield {
      match: code,
      groups: [],
      input,
      offset: candidate.index + codeOffset,
      replacement: "***",
    };
  }
}

function* matchPairingQrImages(input: string): Iterable<RedactMatch> {
  const pattern =
    // oxlint-disable-next-line eslint/no-control-regex -- Historical terminal output can color the Setup code label.
    /Scan this with the OpenClaw mobile app \(Onboarding -> Scan QR\)\.\r?\n\r?\n([\s\S]*?)(?=\r?\n\r?\n(?:\x1b\[[0-9;]*m)*Setup code:|$)/gu;
  for (const candidate of input.matchAll(pattern)) {
    const image = candidate[1]!;
    if (!/[▀▄█]/u.test(image)) {
      continue;
    }
    yield {
      match: image,
      groups: [],
      input,
      offset: candidate.index + candidate[0].length - image.length,
      replacement: "[redacted pairing QR]",
    };
  }
}

// These are recognized bearer formats emitted by the pairing owners. Keep this
// module browser-safe: the Control UI uses the same default redaction patterns.
export const PAIRING_REDACT_PATTERNS: readonly RedactPattern[] = [
  { source: "pairing setup payloads", exec: matchSetupCodes },
  { source: "pairing join URLs", exec: matchJoinUrls },
  String.raw`/[#?&]bootstrapToken=([^&#\s"'<>]+)/g`,
  // Older file logs contain the complete terminal image, even when their display
  // message is truncated. Remove the image at egress as well as the setup code.
  { source: "pairing terminal QR images", exec: matchPairingQrImages },
];
