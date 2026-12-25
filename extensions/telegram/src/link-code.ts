import { randomBytes } from "node:crypto";

const LINK_CODE_PREFIX = "openclaw_";
const LINK_START_RE = new RegExp(`^/start ${LINK_CODE_PREFIX}[\\w-]{22}$`);

export function createTelegramLinkCode(): string {
  return `${LINK_CODE_PREFIX}${randomBytes(16).toString("base64url")}`;
}

export function isTelegramLinkStart(text: string | undefined): boolean {
  return LINK_START_RE.test(text ?? "");
}
