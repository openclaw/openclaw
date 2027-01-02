import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const UNIT_MULTIPLIERS: Record<string, number> = {
  b: 1,
  kb: 1024,
  k: 1024,
  mb: 1024 ** 2,
  m: 1024 ** 2,
  gb: 1024 ** 3,
  g: 1024 ** 3,
  tb: 1024 ** 4,
  t: 1024 ** 4,
};

function invalidByteSize(raw: string, reason?: string): Error {
  const value = raw.trim() ? `"${raw}"` : "empty value";
  const prefix = reason
    ? `Invalid byte size (${reason}): ${value}.`
    : `Invalid byte size: ${value}.`;
  return new Error(`${prefix} Use values like 512kb, 10mb, 1gb, or 500.`);
}

export function parseByteSize(raw: string): number {
  const trimmed = normalizeLowercaseStringOrEmpty(raw);
  if (!trimmed) {
    throw invalidByteSize(raw, "empty");
  }

  const m = /^(\d+)(?:\.(\d+))?([a-z]+)?$/.exec(trimmed);
  if (!m) {
    throw invalidByteSize(raw);
  }

  const whole = Number(m[1]);
  if (!Number.isSafeInteger(whole)) {
    throw invalidByteSize(raw);
  }

  const fraction = m[2] ?? "";
  const unit = m[3] ?? "b";
  const multiplier = UNIT_MULTIPLIERS[unit];
  if (typeof multiplier !== "number") {
    throw invalidByteSize(raw, `unknown unit "${unit}"`);
  }

  const roundingDigits = Math.log2(multiplier) + 1;
  const fractionDigits = fraction.slice(0, roundingDigits);
  const scale = 10n ** BigInt(fractionDigits.length);
  const scaledBytes = (BigInt(whole) * scale + BigInt(fractionDigits || "0")) * BigInt(multiplier);
  const bytes = Number((scaledBytes + scale / 2n) / scale);
  if (!Number.isSafeInteger(bytes)) {
    throw invalidByteSize(raw);
  }
  return bytes;
}
