import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";

const LINK = /\[[^\]]*\]\([^)\s]*\)|<[a-z][\w+.-]*:[^>\s]*>|\b[a-z][\w+.-]*:\/\/\S+|\bwww\.\S+/giu;

export function isThinTitleOpening(message: string): boolean {
  const source = stripInboundMetadata(message).trim();
  if (!source || source.startsWith("/")) {
    return false;
  }
  const text = source.replace(LINK, "");
  return text === source ? source.split(/\s+/u).length < 4 : !text.trim();
}
