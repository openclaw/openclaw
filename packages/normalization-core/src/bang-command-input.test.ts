import { describe, expect, it } from "vitest";
import { isBangCommandInput, stripAdjacentLeadingBang } from "./bang-command-input.js";

describe("isBangCommandInput", () => {
  it("treats punctuation-only bangs as chat text", () => {
    for (const text of ["!?", "!?!", "!?? Really?", "!!!", "  !!!"]) {
      expect(isBangCommandInput(text), text).toBe(false);
    }
  });

  it("keeps real bang commands out of chat text", () => {
    for (const text of ["! echo hi", "!poll", "!echo hi", "  !ls"]) {
      expect(isBangCommandInput(text), text).toBe(true);
    }
    for (const text of ["", "   ", "hello!", "hello ! echo", undefined]) {
      expect(isBangCommandInput(text), String(text)).toBe(false);
    }
  });

  it("leaves markdown images to the markdown pipeline", () => {
    expect(isBangCommandInput("![alt](https://x.test/a.png)")).toBe(false);
  });
});

describe("stripAdjacentLeadingBang", () => {
  it("drops only a leading bang", () => {
    expect(stripAdjacentLeadingBang("!echo hi")).toBe("echo hi");
    expect(stripAdjacentLeadingBang("!!")).toBe("!");
    expect(stripAdjacentLeadingBang("echo hi")).toBe("echo hi");
  });
});
