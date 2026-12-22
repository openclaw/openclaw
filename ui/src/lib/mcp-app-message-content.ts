import type { ContentBlock } from "@modelcontextprotocol/client";
import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { revealInvisibleConfirmChars } from "./mcp-app-confirm-text.ts";

/** Named text is an attachment; only untitled text enters the chat command/parser path. */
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

// Both the review banner and the sender use the same attachment representation.
export function mcpAttachment(block: ContentBlock) {
  const rawTitle = block._meta?.["openai/title"];
  const title = typeof rawTitle === "string" ? rawTitle : undefined;
  switch (block.type) {
    case "text":
      return title?.trim()
        ? { kind: "text" as const, value: block.text, name: title.trim() }
        : undefined;
    case "resource_link":
      return {
        kind: "text" as const,
        value: JSON.stringify(block, null, 2),
        name: block.title?.trim() || block.name,
      };
    case "resource":
      if ("text" in block.resource) {
        return {
          kind: "text" as const,
          value: JSON.stringify(block.resource, null, 2),
          name: title?.trim() || block.resource.uri,
        };
      }
      if ("blob" in block.resource) {
        return {
          kind: "binary" as const,
          value: block.resource.blob,
          name: title,
          mimeType: block.resource.mimeType,
          uri: block.resource.uri,
        };
      }
      break;
    case "audio":
      return null;
    case "image":
      return {
        kind: "image" as const,
        value: block.data.replace(/\s+/g, ""),
        name: title,
        mimeType: block.mimeType,
      };
  }
  return null;
}

export function summarizeMcpMessage(content: readonly ContentBlock[]) {
  let count = 0;
  let bytes = 0;
  let firstBody = "";
  for (const block of content) {
    if (block.type === "text") {
      firstBody ||= block.text;
    }
    if (block.type === "resource" && "text" in block.resource) {
      firstBody ||= block.resource.text;
    }
    const part = mcpAttachment(block);
    if (!part) {
      continue;
    }
    bytes +=
      part.kind === "text"
        ? new Blob([part.value]).size
        : estimateBase64DecodedBytes(part.value.replace(/\s+/g, ""));
    count++;
  }
  const body = mcpAppMessageText(content) || firstBody;
  let prefix = "";
  for (const point of body) {
    if (prefix.length + point.length > 200) {
      break;
    }
    prefix += point;
  }
  const excerpt =
    revealInvisibleConfirmChars(JSON.stringify(prefix)).slice(1, -1) +
    (body.length > prefix.length ? "…" : "");
  return { excerpt, count, bytes };
}
