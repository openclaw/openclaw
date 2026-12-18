import { describe, expect, it } from "vitest";
import {
  countSlackTextUtf8Bytes,
  truncateSlackText,
  truncateSlackTextByUtf8Bytes,
} from "./truncate.js";

describe("truncateSlackText", () => {
  it("drops a surrogate-pair emoji whole when it straddles the limit", () => {
    const out = truncateSlackText("abc😀def", 5);
    expect(out).toBe("abc…");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false);
  });

  it("keeps an emoji that fits before the cut", () => {
    expect(truncateSlackText("😀abcdef", 5)).toBe("😀ab…");
  });
});

describe("truncateSlackTextByUtf8Bytes", () => {
  it("does not split emoji at the byte boundary", () => {
    const result = truncateSlackTextByUtf8Bytes("😀".repeat(2_000), 4_000);

    expect(result.endsWith("…")).toBe(true);
    expect(result).not.toContain("�");
    expect(countSlackTextUtf8Bytes(result)).toBeLessThanOrEqual(4_000);
  });
});
