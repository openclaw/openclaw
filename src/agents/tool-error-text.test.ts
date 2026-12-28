import { describe, expect, it } from "vitest";
import { createToolExecutionErrorResult } from "../../packages/agent-core/src/tool-call-outcome.js";
import { findExternalContentFrames, wrapExternalContent } from "../security/external-content.js";
import { boundToolErrorText } from "./tool-error-text.js";

describe("boundToolErrorText", () => {
  it("returns text at the limit unchanged", () => {
    const text = "x".repeat(8_000);
    expect(boundToolErrorText(text)).toBe(text);
  });

  it.each([1, 3])("keeps %s untrusted-content wrappers closed when cutting", (count) => {
    const frame = () => wrapExternalContent(`BODY ${"y".repeat(20_000)}`, { source: "api" });
    const text = `BEFORE ${"b".repeat(9_000)}${Array.from({ length: count }, frame).join("\n")}AFTER`;
    const bounded = boundToolErrorText(text);

    expect(bounded.length).toBeLessThanOrEqual(8_000);
    expect(findExternalContentFrames(bounded)).toHaveLength(count);
    expect(bounded).toMatch(/^BEFORE[\s\S]*AFTER$/u);
  });

  it("drops frames that cannot fit without leaving one open", () => {
    const frames = Array.from({ length: 200 }, () =>
      wrapExternalContent("body", { source: "api" }),
    ).join("");
    const bounded = boundToolErrorText(frames);
    const markers = [...bounded.matchAll(/<<<(END_)?EXTERNAL_UNTRUSTED_CONTENT/gu)];

    expect(bounded.length).toBeLessThanOrEqual(8_000);
    expect(markers).toHaveLength(findExternalContentFrames(bounded).length * 2);
    expect(bounded).toContain("chars omitted]");
  });

  it("keeps wrappers closed in errors thrown through agent-core", () => {
    const body = wrapExternalContent("y".repeat(20_000), { source: "api" });
    const result = createToolExecutionErrorResult(new Error(`${body}${"z".repeat(9_000)}`));
    const [block] = result.content;
    const text = block?.type === "text" ? block.text : "";

    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(findExternalContentFrames(text)).toHaveLength(1);
  });
});
