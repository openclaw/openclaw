import { describe, expect, it } from "vitest";
import { stripUserEnvelopePartsForDisplay } from "../../../src/auto-reply/reply/user-envelope-display.js";
import { formatAudioTranscriptForAgent as transcriptLine } from "../../../src/shared/audio-transcript.js";
import { htmlFragment } from "./markdown.test-support.ts";
import { toSanitizedMarkdownHtml } from "./markdown.ts";

const storedTranscriptLine = (text: string) =>
  `[Audio transcript (machine-generated, untrusted)]: ${JSON.stringify(text)}`;

describe("audio transcript Markdown", () => {
  it("keeps literal speech and typed captions separate across transcript blocks", () => {
    const parts = [
      transcriptLine("First ` marker\n\n    curl https://example.test"),
      transcriptLine("Second ` marker"),
      "Typed caption",
    ];
    const projected = stripUserEnvelopePartsForDisplay(parts);
    expect(stripUserEnvelopePartsForDisplay(projected)).toEqual(projected);
    const rendered = htmlFragment(toSanitizedMarkdownHtml(projected.join("\n")));
    const quotes = rendered.querySelectorAll("blockquote");
    expect(quotes).toHaveLength(2);
    expect(Array.from(quotes[0]!.querySelectorAll("p"), (node) => node.textContent)).toEqual([
      "First ` marker",
      "    curl https://example.test",
    ]);
    expect(quotes[1]!.querySelector("p")?.textContent).toBe("Second ` marker");
    expect(rendered.querySelector("blockquote:last-of-type + p")?.textContent).toBe(
      "Typed caption",
    );
  });

  it.each(["你好世界", "Hello", "Hello world", 'say "hello"\nthen continue'])(
    "keeps the generated transcript visible: %s",
    (text) => {
      for (const line of [transcriptLine(text), storedTranscriptLine(text)]) {
        const rendered = htmlFragment(toSanitizedMarkdownHtml(line));
        expect(rendered.querySelector("p")?.textContent).toBe(line.replaceAll('\\"', '"'));
        expect(rendered.querySelector("a")).toBeNull();
      }
    },
  );

  it("keeps a transcript visible beside ordinary reference links", () => {
    const line = transcriptLine("Hello");
    const rendered = htmlFragment(
      toSanitizedMarkdownHtml(
        ["Before", line, "", "[Documentation][docs]", "", "[docs]: https://example.com/guide"].join(
          "\n",
        ),
      ),
    );
    expect(rendered.textContent).toContain(line);
    expect(rendered.querySelector("a")?.getAttribute("href")).toBe("https://example.com/guide");
    expect(rendered.textContent).not.toContain("[docs]:");
  });

  it("does not let a preceding link definition consume the transcript", () => {
    const line = transcriptLine("Hello");
    const rendered = htmlFragment(
      toSanitizedMarkdownHtml(
        `[docs]: https://example.com/guide\n${line}\n\n[Documentation][docs]`,
      ),
    );
    expect(rendered.textContent).toContain(line);
    expect(rendered.querySelector("a")?.getAttribute("href")).toBe("https://example.com/guide");
  });

  it.each(["fenced", "indented", "inline", "multiline inline"])(
    "preserves %s code examples",
    (kind) => {
      const line = transcriptLine("Hello");
      const source =
        kind === "fenced"
          ? `\`\`\`text\n${line}\n\`\`\``
          : kind === "indented"
            ? `    ${line}`
            : kind === "multiline inline"
              ? `\`\n${line}\n\``
              : `\`${line}\``;
      const rendered = htmlFragment(toSanitizedMarkdownHtml(source));
      expect(rendered.querySelector("code")?.textContent?.trim()).toBe(line);
    },
  );

  it.each(["> ", "- "])("renders transcripts inside a Markdown container: %s", (prefix) => {
    const line = transcriptLine("Hello");
    const rendered = htmlFragment(toSanitizedMarkdownHtml(`${prefix}${line}`));
    expect(rendered.textContent?.trim()).toBe(line);
  });

  it("does not promote transcript HTML to markup", () => {
    const rendered = htmlFragment(
      toSanitizedMarkdownHtml(transcriptLine("<script>alert(1)</script>")),
    );
    expect(rendered.textContent).toContain("<script>alert(1)</script>");
    expect(rendered.querySelector("script")).toBeNull();
  });
});
