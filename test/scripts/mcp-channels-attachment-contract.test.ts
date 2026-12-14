import { describe, expect, it } from "vitest";
import { hasExpectedSeededMcpAttachment } from "../../scripts/e2e/lib/mcp-channels-attachment-contract.mjs";

describe("MCP channels Docker attachment contract", () => {
  it("accepts the canonical seeded attachment", () => {
    const canonicalAttachment = {
      type: "openclaw_media",
      media: {
        url: "media://inbound/seeded-image.png",
        contentType: "image/png",
        kind: "image",
        fileName: "seeded-image.png",
        sizeBytes: 3,
        transcribed: false,
      },
    };

    expect(hasExpectedSeededMcpAttachment(canonicalAttachment)).toBe(true);
  });
});
