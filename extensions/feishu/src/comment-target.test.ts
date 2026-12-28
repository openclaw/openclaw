import { describe, expect, it } from "vitest";
import {
  buildFeishuCommentTarget,
  normalizeCommentFileType,
  parseFeishuCommentTarget,
} from "./comment-target.js";

describe("feishu comment target", () => {
  it("accepts bitable as a comment file type", () => {
    expect(normalizeCommentFileType("bitable")).toBe("bitable");
  });

  it("round-trips a bitable record comment target", () => {
    const target = buildFeishuCommentTarget({
      fileType: "bitable",
      fileToken: "bascn123",
      commentId: "7715116813910035488",
    });
    expect(target).toBe("comment:bitable:bascn123:7715116813910035488");
    expect(parseFeishuCommentTarget(target)).toEqual({
      fileType: "bitable",
      fileToken: "bascn123",
      commentId: "7715116813910035488",
    });
  });

  it("still rejects unknown file types", () => {
    expect(normalizeCommentFileType("wiki")).toBeUndefined();
  });
});
