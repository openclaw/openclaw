import { describe, expect, it } from "vitest";
import { getMSTeamsReactionEmoji, resolveMSTeamsReactionEmoji } from "./reaction-types.js";

describe("MSTeams reaction type lookup", () => {
  it.each([
    { input: " LIKE ", get: "\u{1F44D}", resolve: "\u{1F44D}" },
    { input: "unknown_custom", get: undefined, resolve: "unknown_custom" },
    { input: "constructor", get: undefined, resolve: "constructor" },
  ])("maps $input without inherited Object.prototype values", ({ input, get, resolve }) => {
    expect(getMSTeamsReactionEmoji(input)).toBe(get);
    expect(typeof resolveMSTeamsReactionEmoji(input)).toBe("string");
    expect(resolveMSTeamsReactionEmoji(input)).toBe(resolve);
  });
});
