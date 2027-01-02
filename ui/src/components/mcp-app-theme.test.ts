import { describe, expect, it } from "vitest";
import { collectMcpAppStyleVariables } from "./mcp-app-theme.ts";

describe("collectMcpAppStyleVariables", () => {
  it("publishes trimmed, non-empty values", ({ onTestFinished }) => {
    const root = document.documentElement;
    const previousStyle = root.getAttribute("style");
    onTestFinished(() => {
      if (previousStyle === null) {
        root.removeAttribute("style");
      } else {
        root.setAttribute("style", previousStyle);
      }
    });
    root.style.setProperty("--card", "  #161920  ");
    root.style.setProperty("--bg", "#0e1015");
    root.style.setProperty("--bg-elevated", "   ");
    const variables = collectMcpAppStyleVariables();

    expect(variables["--color-background-primary"]).toBe("#161920");
    expect(variables).not.toHaveProperty("--color-background-tertiary");
    expect(
      Object.values(variables).every(
        (value) => typeof value === "string" && value === value.trim(),
      ),
    ).toBe(true);
  });
});
