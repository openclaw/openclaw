import { describe, expect, it } from "vitest";
import { buildCredentialSafetyPrompt } from "./credential-safety-prompt.js";

describe("buildCredentialSafetyPrompt", () => {
  it.each([
    { name: "unavailable controls", input: { controlToolsAvailable: false }, lines: 4 },
    { name: "available controls", input: { controlToolsAvailable: true }, lines: 3 },
    { name: "legacy tool name", input: "legacy-secrets-tool", lines: 2 },
    { name: "omitted availability", input: undefined, lines: 2 },
    { name: "unknown availability", input: {}, lines: 2 },
  ])("scopes guidance to known availability for $name", ({ input, lines }) => {
    const prompt = buildCredentialSafetyPrompt(input);

    expect(prompt.split("\n")).toHaveLength(lines);
    expect(prompt.includes("openclaw channels add <channel>")).toBe(lines === 4);
    expect(prompt.includes("User-supplied credentials:")).toBe(lines > 2);
    expect(prompt.includes("without repeating values")).toBe(lines > 2);
    expect(prompt.includes("say how they were used or stored")).toBe(lines > 2);
    expect(prompt).not.toContain("legacy-secrets-tool");
  });

  it.each([false, true])(
    "omits group-login and channel-setup bullets when messaging is unavailable (controls=%s)",
    (controlToolsAvailable) => {
      const prompt = buildCredentialSafetyPrompt({
        controlToolsAvailable,
        messagingAvailable: false,
      });

      expect(prompt.split("\n")).toHaveLength(2);
      expect(prompt).toContain("Permission blocks:");
      expect(prompt).toContain("User-supplied credentials:");
      expect(prompt).not.toContain("Group login or pairing:");
      expect(prompt).not.toContain("openclaw channels add <channel>");
    },
  );
});
