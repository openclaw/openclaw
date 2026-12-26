import { describe, expect, it } from "vitest";
import { TRAILING_SESSION_FOOTERS } from "./github-publication-content.js";

const FOOTER = "---\n[View the OpenClaw team session](https://team.example/chat)";

describe("TRAILING_SESSION_FOOTERS", () => {
  it("strips the same text as the nested-quantifier form", () => {
    const reference = /(?:\s*---\s*\n\[View the OpenClaw team session\]\([^\r\n)]*\)\s*)+$/u;
    const pieces = [
      " ",
      "\n",
      "\t",
      "x",
      FOOTER,
      "---",
      "\n[View the OpenClaw team session](",
      ")",
    ];
    const mismatches: string[] = [];
    let bodies = [""];
    for (let length = 0; length <= 5; length++) {
      for (const body of bodies) {
        if (body.replace(TRAILING_SESSION_FOOTERS, "") !== body.replace(reference, "")) {
          mismatches.push(JSON.stringify(body));
        }
      }
      bodies = bodies.flatMap((body) => pieces.map((piece) => body + piece));
    }
    expect(mismatches).toEqual([]);
    expect(`Body\n\n${FOOTER}\n\n${FOOTER}\n`.replace(TRAILING_SESSION_FOOTERS, "")).toBe("Body");
  });

  it("scans footer-shaped runs and long whitespace in linear time", () => {
    const unit = "\t---\n[View the OpenClaw team session]()";
    const inputs = [
      `Body text.${unit.repeat(26)}X`,
      `a${" ".repeat(65_536)}X`,
      `a${"\t\n".repeat(32_768)}---`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      expect(input.replace(TRAILING_SESSION_FOOTERS, "")).toBe(input);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});
