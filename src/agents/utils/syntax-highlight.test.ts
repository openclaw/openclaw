import { describe, expect, it } from "vitest";
import { getLanguageFromPath } from "../modes/interactive/theme/theme.js";
import { highlight, supportsLanguage } from "./syntax-highlight.js";

describe("syntax highlighting", () => {
  it("loads highlight.js through the package export and renders themed output", () => {
    expect(supportsLanguage("javascript")).toBe(true);

    const highlighted = highlight("const answer = 42;", "javascript", {
      keyword: (text) => `[${text}]`,
    });

    expect(highlighted).toContain("[const]");
  });

  it("highlights every file type the read tool maps and leaves rare languages plain", () => {
    const extensions =
      "ts tsx js jsx mjs cjs py rb rs go java kt swift c h cpp cc cxx hpp cs php sh bash zsh ps1 sql html htm css scss less json yaml yml toml xml md markdown dockerfile makefile cmake lua perl r scala clj ex exs erl hs ml vim graphql proto";
    const unsupported = extensions
      .split(" ")
      .filter((extension) => !supportsLanguage(getLanguageFromPath(`file.${extension}`)!));
    expect(unsupported).toEqual([]);
    expect(supportsLanguage("fortran")).toBe(false);
  });
});
