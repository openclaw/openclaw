import { describe, expect, it } from "vitest";
import { resolveManagedMediaKind } from "./managed-image-attachments.media-kind.js";

describe("resolveManagedMediaKind", () => {
  it("admits EPUB documents", () => {
    expect(resolveManagedMediaKind("application/epub+zip")).toBe("document");
  });
});
