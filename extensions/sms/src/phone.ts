export function normalizeSmsPhoneNumber(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^(?:sms|twilio-sms):/i, "")
    .trim();
  // A sender ID such as "A4520123456" is not a phone number; dropping its letters would make it one.
  if (!trimmed || /\p{L}/u.test(trimmed)) {
    return trimmed;
  }
  const withPlus = trimmed.startsWith("+") ? trimmed : `+${trimmed}`;
  return withPlus.replace(/[^\d+]/g, "");
}

export function looksLikeSmsPhoneNumber(raw: string): boolean {
  const normalized = normalizeSmsPhoneNumber(raw);
  return /^\+[1-9]\d{6,14}$/.test(normalized);
}

export function normalizeSmsAllowFrom(raw: string): string {
  if (raw.trim() === "*") {
    return "*";
  }
  return normalizeSmsPhoneNumber(raw);
}
