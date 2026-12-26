// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SlashCommandDef } from "../../../lib/chat/commands.ts";
import { readComposerHintPrefix } from "./chat-composer-hint-prefix.ts";

const commands: SlashCommandDef[] = [
  {
    key: "steer",
    name: "steer",
    description: "Steer",
    source: "native",
    icon: "send",
    args: "<message>",
  },
  {
    key: "review-pr",
    name: "review-pr",
    description: "Review PR",
    source: "skill",
    skillReferenceable: true,
    skillDisplayName: "Review PR",
  },
];

describe("readComposerHintPrefix", () => {
  it("mirrors the leading registered command pill and its trailing draft text", () => {
    expect(readComposerHintPrefix("/steer ", commands)).toEqual({
      kind: "chip",
      name: "steer",
      label: "/steer",
      icon: "send",
      rest: " ",
    });
  });

  it("mirrors the leading skill pill with its display label", () => {
    expect(readComposerHintPrefix("/review-pr ", commands)).toEqual({
      kind: "chip",
      name: "review-pr",
      label: "Review PR",
      icon: "sparkles",
      rest: " ",
    });
  });

  it("falls back to the raw draft when nothing resolves", () => {
    expect(readComposerHintPrefix("/unknown ", commands)).toEqual({
      kind: "text",
      text: "/unknown ",
    });
    expect(readComposerHintPrefix("hello /steer ", commands)).toEqual({
      kind: "text",
      text: "hello /steer ",
    });
  });
});
