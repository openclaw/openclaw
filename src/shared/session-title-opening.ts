import { markdownToIR } from "../../packages/markdown-core/src/ir.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";

export function isThinTitleOpening(message: string): boolean {
  const source = stripInboundMetadata(message).trim();
  if (!source || source.startsWith("/")) {
    return false;
  }
  const { text, links } = markdownToIR(source);
  if (!links.length) {
    return source.split(/\s+/u).length < 4;
  }
  let end = 0;
  for (const link of links) {
    if (text.slice(end, link.start).trim()) {
      return false;
    }
    end = link.end;
  }
  return !text.slice(end).trim();
}
