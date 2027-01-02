import { describe, expect, it } from "vitest";
import { resolveManagedMediaKind } from "./managed-image-attachments.media-kind.js";

describe("resolveManagedMediaKind", () => {
  it("admits EPUB documents only when the caller allows them", () => {
    expect(resolveManagedMediaKind("application/epub+zip")).toBeNull();
    expect(resolveManagedMediaKind("application/epub+zip", { allowEpub: true })).toBe("document");
  });
});
