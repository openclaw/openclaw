import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { createTuiAutocompleteProvider } from "./tui-autocomplete.js";
import { createTuiReferences } from "./tui-references.js";

describe("createTuiAutocompleteProvider", () => {
  it("only scans ordinary paths after explicit completion", async () => {
    const provider = createTuiAutocompleteProvider([], process.cwd());
    const natural = provider.getSuggestions(["./src/"], 0, 6, {
      signal: new AbortController().signal,
    });

    await expect(natural).resolves.toBeNull();
    await expect(
      provider.getSuggestions(["./src/"], 0, 6, {
        force: true,
        signal: new AbortController().signal,
      }),
    ).resolves.not.toBeNull();
  });

  const references = createTuiReferences(
    [],
    [
      {
        name: "review_patch",
        source: "skill",
        skillReferenceable: true,
        description: "Inspect a change",
        skillDisplayName: "Patch review",
      },
      { name: "hidden", source: "skill", skillReferenceable: false, description: "Template" },
    ],
    [{ id: "review", name: "Code reviewer" }],
  );

  it("completes referenceable skills mid-message without eating the next word or punctuation", async () => {
    const provider = createTuiAutocompleteProvider([], process.cwd(), undefined, {
      references,
      emojiShortcodesEnabled: false,
    });
    const opts = { signal: new AbortController().signal };
    for (const query of ["$", "$review-p", "$patch", "$inspect"]) {
      const lines = ["Please", `use ${query}atch, then report`];
      const col = 4 + query.length;
      const result = await provider.getSuggestions(lines, 1, col, opts);
      expect(result?.items.map((item) => item.value)).toEqual(["$review_patch"]);
      expect(provider.applyCompletion(lines, 1, col, result!.items[0]!, query)).toEqual({
        lines: ["Please", "use $review_patch, then report"],
        cursorLine: 1,
        cursorCol: 17,
      });
    }
    for (const text of [
      "`use $rev",
      "```sh\n$rev",
      "!echo $rev",
      "/model $rev",
      "cost $12",
      "$HOME",
      "https://host/$rev",
      "literal \\$rev",
      "x$rev",
    ]) {
      const lines = text.split("\n");
      expect(
        await provider.getSuggestions(lines, lines.length - 1, lines.at(-1)!.length, opts),
      ).toBeNull();
    }
  });

  async function completeAttachment(path: string, prefix: string, withAgents = false) {
    const fixture = await mkdtemp(join(tmpdir(), "openclaw-tui-autocomplete-"));
    onTestFinished(() => rm(fixture, { recursive: true, force: true }));
    const fdPath = join(fixture, "fd");
    await writeFile(fdPath, `#!/bin/sh\nprintf '${path}\\n'\n`);
    await chmod(fdPath, 0o755);
    const provider = createTuiAutocompleteProvider([], fixture, fdPath, {
      references: withAgents ? references : undefined,
    });
    return provider.getSuggestions([prefix], 0, prefix.length, {
      signal: new AbortController().signal,
    });
  }

  it("uses the provisioned file finder for attachment completion", async () => {
    const suggestions = await completeAttachment("nested/needle.txt", "@needle");
    expect(suggestions).toMatchObject({
      items: [{ label: "needle.txt", value: "@nested/needle.txt" }],
      prefix: "@needle",
    });
  });

  it("keeps agent and attachment picks distinct for a shared prefix", async () => {
    const options = await completeAttachment("review.md", "@rev", true);
    expect(options?.items.map((item) => item.value)).toEqual(["@review", "@review.md"]);
    const provider = createTuiAutocompleteProvider([], process.cwd(), undefined, { references });
    for (const item of options!.items) {
      expect(provider.applyCompletion(["ask @rev"], 0, 8, item, "@rev").lines).toEqual([
        `ask ${item.value} `,
      ]);
    }
    expect(await completeAttachment("review.md", "reviewer@example", true)).toBeNull();
  });

  it("supports quoted attachment prefixes", async () => {
    const suggestions = await completeAttachment("needle file.txt", '@"needle');
    expect(suggestions?.items[0]?.value).toBe('@"needle file.txt"');
  });

  it("omits terminal-unsafe paths while preserving safe Unicode paths", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "openclaw-tui-autocomplete-"));
    const fdPath = join(fixture, "fd");
    await writeFile(fdPath, "#!/bin/sh\nprintf 'raw\\033value.txt\\nمرحبا-東京.txt\\n'\n");
    await chmod(fdPath, 0o755);

    try {
      const provider = createTuiAutocompleteProvider([], fixture, fdPath);
      const suggestions = await provider.getSuggestions(["@"], 0, 1, {
        signal: new AbortController().signal,
      });

      expect(suggestions?.items).toEqual([
        {
          description: "\u2067مرحبا-東京.txt\u2069",
          label: "\u2067مرحبا-東京.txt\u2069",
          value: "@مرحبا-東京.txt",
        },
      ]);
      expect(provider.applyCompletion(["@"], 0, 1, suggestions!.items[0]!, "@")).toEqual({
        cursorCol: "@مرحبا-東京.txt ".length,
        cursorLine: 0,
        lines: ["@مرحبا-東京.txt "],
      });
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it("suggests and applies emoji shortcodes once at least two characters are typed", async () => {
    const provider = createTuiAutocompleteProvider([], process.cwd());
    expect(provider.triggerCharacters).toEqual([":"]);

    await expect(
      provider.getSuggestions([":h"], 0, 2, { signal: new AbortController().signal }),
    ).resolves.toBeNull();

    const forcedSingle = await provider.getSuggestions([":x"], 0, 2, {
      force: true,
      signal: new AbortController().signal,
    });
    expect(forcedSingle?.items[0]).toMatchObject({ value: "❌", label: "❌ :x:" });

    const suggestions = await provider.getSuggestions(["hi :hea world"], 0, 7, {
      signal: new AbortController().signal,
    });
    expect(suggestions?.prefix).toBe(":hea");
    expect(suggestions?.items[0]).toMatchObject({ value: "❤️", label: "❤️ :heart:" });

    expect(
      provider.applyCompletion(["hi :hea world"], 0, 7, suggestions!.items[0]!, ":hea"),
    ).toEqual({
      lines: ["hi ❤️ world"],
      cursorLine: 0,
      cursorCol: "hi ❤️".length,
    });

    expect(
      provider.applyCompletion(["hi :heart: world"], 0, 6, suggestions!.items[0]!, ":hea"),
    ).toEqual({
      lines: ["hi ❤️ world"],
      cursorLine: 0,
      cursorCol: "hi ❤️".length,
    });

    const segmentSuggestions = await provider.getSuggestions([":check_mark"], 0, 11, {
      signal: new AbortController().signal,
    });
    expect(segmentSuggestions?.items.some((item) => item.value === "✅")).toBe(true);
  });

  it("skips emoji suggestions in literal contexts or when disabled", async () => {
    const provider = createTuiAutocompleteProvider([], process.cwd());
    for (const line of ["/model :hea", "!echo :hea", "`:hea`", "https://a.test/:hea", "a:hea"]) {
      const col = line.indexOf(":hea") + 4;
      await expect(
        provider.getSuggestions([line], 0, col, { signal: new AbortController().signal }),
      ).resolves.toBeNull();
    }

    const disabled = createTuiAutocompleteProvider([], process.cwd(), undefined, {
      emojiShortcodesEnabled: false,
    });
    expect(disabled.triggerCharacters).toEqual([]);
    await expect(
      disabled.getSuggestions([":hea"], 0, 4, { signal: new AbortController().signal }),
    ).resolves.toBeNull();
  });
});
