import type { ContentBlock } from "@modelcontextprotocol/client";
import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { revealInvisibleConfirmChars } from "./mcp-app-confirm-text.ts";

export function mcpAppMessageText(content: readonly ContentBlock[]): string {
  return content
    .flatMap((block) => {
      if (block.type !== "text") {
        return [];
      }
      const title = block._meta?.["openai/title"];
      return typeof title === "string" && title.trim() ? [] : [block.text];
    })
    .join("\n\n");
}

// Count the files created by prepareMcpAppMessage, not the JSON transport envelope.
export function summarizeMcpMessage(content: readonly ContentBlock[]) {
  let count = 0;
  let bytes = 0;
  let firstBody = "";
  for (const block of content) {
    const title = block._meta?.["openai/title"];
    if (block.type === "text") {
      firstBody ||= block.text;
      if (typeof title !== "string" || !title.trim()) {
        continue;
      }
      bytes += new Blob([block.text]).size;
    } else if (block.type === "resource_link") {
      bytes += new Blob([JSON.stringify(block, null, 2)]).size;
    } else if (block.type === "resource" && "text" in block.resource) {
      firstBody ||= block.resource.text;
      bytes += new Blob([JSON.stringify(block.resource, null, 2)]).size;
    } else if (block.type === "resource" && "blob" in block.resource) {
      bytes += estimateBase64DecodedBytes(block.resource.blob);
    } else if (block.type === "image") {
      bytes += estimateBase64DecodedBytes(block.data);
    } else {
      continue;
    }
    count++;
  }
  const body = mcpAppMessageText(content) || firstBody;
  const prefix = body.slice(0, 200);
  const excerpt =
    revealInvisibleConfirmChars(JSON.stringify(prefix)).slice(1, -1) +
    (body.length > prefix.length ? "…" : "");
  return { excerpt, count, bytes };
}
