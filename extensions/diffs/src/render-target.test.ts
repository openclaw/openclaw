// Diffs tests cover render target plugin behavior.
import { parseHTML } from "linkedom";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { preloadDiffHTMLMock } = vi.hoisted(() => ({
  preloadDiffHTMLMock: vi.fn(async () => "<div>mock diff</div>"),
}));

vi.mock("@pierre/diffs/ssr", () => ({
  preloadDiffHTML: preloadDiffHTMLMock,
}));

afterAll(() => {
  vi.doUnmock("@pierre/diffs/ssr");
  vi.resetModules();
});

import { resolveDiffImageRenderOptions, resolveDiffsPluginDefaults } from "./config.js";
import { renderDiffDocument } from "./render.js";

const DEFAULT_DIFFS_TOOL_DEFAULTS = resolveDiffsPluginDefaults(undefined);

function createRenderOptions() {
  return {
    presentation: DEFAULT_DIFFS_TOOL_DEFAULTS,
    image: resolveDiffImageRenderOptions({ defaults: DEFAULT_DIFFS_TOOL_DEFAULTS }),
    expandUnchanged: false,
  };
}

describe("renderDiffDocument render targets", () => {
  beforeEach(() => {
    preloadDiffHTMLMock.mockClear();
  });

  it("renders only the viewer variant for before/after viewer mode", async () => {
    const rendered = await renderDiffDocument(
      {
        kind: "before_after",
        before: "one\n",
        after: "two\n",
      },
      createRenderOptions(),
      "viewer",
    );

    expect(rendered.html).toContain("mock diff");
    expect(rendered.imageHtml).toBeUndefined();
    expect(preloadDiffHTMLMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { pack: true, lang: undefined, loader: "../../../diffs-language-pack/assets/viewer.js" },
    { pack: false, lang: undefined, loader: "../../assets/viewer.js" },
    { pack: true, lang: "text", loader: "../../assets/viewer.js" },
  ])(
    "selects the viewer for Main.hs with pack=$pack and lang=$lang",
    async ({ pack, lang, loader }) => {
      const { html } = await renderDiffDocument(
        { kind: "before_after", path: "Main.hs", lang, before: "x = 1\n", after: "x = 2\n" },
        { ...createRenderOptions(), languagePackAvailable: pack },
        "viewer",
      );

      expect(html).toContain(`src="${loader}"`);
    },
  );

  it("loads both filename grammars for a rename without forcing either onto both sides", async () => {
    const { html } = await renderDiffDocument(
      {
        kind: "patch",
        patch: [
          "diff --git a/Main.hs b/Main.cpp",
          "similarity index 50%",
          "rename from Main.hs",
          "rename to Main.cpp",
          "--- a/Main.hs",
          "+++ b/Main.cpp",
          "@@ -1 +1 @@",
          "-square width = width * width",
          "+int square(int width) { return width * width; }",
        ].join("\n"),
      },
      { ...createRenderOptions(), languagePackAvailable: true },
      "viewer",
    );

    expect.assert(html);
    const { document } = parseHTML(html);
    const payload = document.querySelector("[data-openclaw-diff-payload]")?.textContent;
    expect.assert(payload);
    const { langs, fileDiff } = JSON.parse(payload);
    expect(new Set(langs)).toEqual(new Set(["haskell", "cpp"]));
    expect(fileDiff.lang).toBeUndefined();
    expect(html).toContain('src="../../../diffs-language-pack/assets/viewer.js"');
  });

  it("renders both variants for before/after both mode", async () => {
    const rendered = await renderDiffDocument(
      {
        kind: "before_after",
        before: "one\n",
        after: "two\n",
      },
      createRenderOptions(),
      "both",
    );

    expect(rendered.html).toContain("mock diff");
    expect(rendered.imageHtml).toContain("mock diff");
    expect(preloadDiffHTMLMock).toHaveBeenCalledTimes(1);
  });

  it("renders only the image variant for patch image mode", async () => {
    const rendered = await renderDiffDocument(
      {
        kind: "patch",
        patch: [
          "diff --git a/a.ts b/a.ts",
          "--- a/a.ts",
          "+++ b/a.ts",
          "@@ -1 +1 @@",
          "-a",
          "+b",
        ].join("\n"),
      },
      createRenderOptions(),
      "image",
    );

    expect(rendered.html).toBeUndefined();
    expect(rendered.imageHtml).toContain("mock diff");
    expect(preloadDiffHTMLMock).toHaveBeenCalledTimes(1);
  });
});
