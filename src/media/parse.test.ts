import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { stripMatchingMediaDirectives } from "./parse-output.js";
import { splitMediaFromOutput } from "./parse.js";

type SplitMediaFromOutputOptions = NonNullable<Parameters<typeof splitMediaFromOutput>[1]>;

describe("splitMediaFromOutput", () => {
  function expectParsedMediaOutputCase(
    input: string,
    expected: {
      mediaUrls?: readonly string[];
      text?: string;
      audioAsVoice?: boolean;
    },
    options?: SplitMediaFromOutputOptions,
  ) {
    const result = splitMediaFromOutput(input, options);
    expect(result.text).toBe(expected.text ?? "");
    if ("audioAsVoice" in expected) {
      expect(result.audioAsVoice).toBe(expected.audioAsVoice);
    } else {
      expect(result.audioAsVoice).toBeUndefined();
    }
    if ("mediaUrls" in expected) {
      expect(result.mediaUrls).toEqual(expected.mediaUrls);
    } else {
      expect(result.mediaUrls).toBeUndefined();
    }
    return result;
  }

  function expectStableAudioAsVoiceDetectionCase(input: string) {
    for (const output of [splitMediaFromOutput(input), splitMediaFromOutput(input)]) {
      expect(output.audioAsVoice).toBe(true);
    }
  }

  function expectAcceptedMediaPathCase(expectedPath: string, input: string) {
    expectOrderedMediaOutputCase(input, [expectedPath]);
  }

  function expectOrderedMediaOutputCase(input: string, mediaUrls: readonly string[]) {
    const result = expectParsedMediaOutputCase(input, { mediaUrls });
    expect(result.segments).toEqual(mediaUrls.map((url) => ({ type: "media", url })));
  }

  function expectRejectedMediaPathCase(input: string) {
    expectParsedMediaOutputCase(input, { mediaUrls: undefined });
  }

  function expectUnrecognizedMediaTextCase(input: string, options?: SplitMediaFromOutputOptions) {
    expectParsedMediaOutputCase(input, { mediaUrls: undefined, text: input }, options);
  }

  function expectPolicyRejectedMediaUrlCase(input: string) {
    const result = expectParsedMediaOutputCase(input, { mediaUrls: undefined, text: "" });
    expect(result.rejectedMediaCount).toBe(1);
  }

  it.each(["**", "*", "__", "_", "`", "``"])(
    "attaches a whole MEDIA line wrapped in %s, preserving its caption and footer",
    (marker) => {
      const clipPath = "deliveries/dear_openclaw/my__clip.mp4";
      const input = `Video\r\n  ${marker}MEDIA:${clipPath}${marker}  \r\nLearned`;
      expectParsedMediaOutputCase(input, { text: "Video\r\nLearned", mediaUrls: [clipPath] });
      expect(stripMatchingMediaDirectives(input, (url) => url === clipPath)).toEqual({
        text: "Video\r\nLearned",
        stripped: true,
      });
    },
  );

  const firstTickPath = "/tmp/a`b.png";
  const secondTickPath = "/tmp/c`d.png";
  const firstLine = `MEDIA:"${firstTickPath}"`;
  const secondLine = `MEDIA:"${secondTickPath}"`;
  const codeExample = `Use \`example\n${secondLine}`;
  it.each([
    {
      name: "attaches consecutive paths with literal backticks",
      input: `${firstLine}\n${secondLine}`,
      mediaUrls: [firstTickPath, secondTickPath],
    },
    {
      name: "attaches bold directives with literal backticks",
      input: `**${firstLine}**\n**${secondLine}**`,
      mediaUrls: [firstTickPath, secondTickPath],
    },
    {
      name: "keeps the closing backtick of a multiline example after an attachment",
      input: `${firstLine}\n${codeExample}`,
      text: codeExample,
      mediaUrls: [firstTickPath],
    },
    {
      name: "keeps an unmatched backtick in prose between directives",
      input: `${firstLine}\nUse \`example\n**MEDIA:deliveries/clip.mp4**`,
      text: "Use `example",
      mediaUrls: [firstTickPath, "deliveries/clip.mp4"],
    },
    {
      name: "keeps fenced and inline examples after a filename with a backtick",
      input: firstLine + "\n```md\n**MEDIA:clip.mp4**\n```\nUse `MEDIA:clip.mp4` here.",
      text: "```md\n**MEDIA:clip.mp4**\n```\nUse `MEDIA:clip.mp4` here.",
      mediaUrls: [firstTickPath],
    },
    {
      name: "keeps quotes and spaces in paths without joining directives",
      input: 'MEDIA:"/tmp/a `large image.png"\r\n**MEDIA:"/tmp/c`d preview.png"**',
      mediaUrls: ["/tmp/a `large image.png", "/tmp/c`d preview.png"],
    },
  ])("MEDIA line boundaries: $name", ({ input, text, mediaUrls }) => {
    const parsed = expectParsedMediaOutputCase(input, { text, mediaUrls });
    expect(parsed.segments?.filter((segment) => segment.type === "media")).toEqual(
      mediaUrls.map((url) => ({ type: "media", url })),
    );
  });

  it.each([
    "/tmp/final re`port image.png",
    "/tmp/final `report image.png",
    "/tmp/final.v1 `draft image.png",
    "/tmp/final (`report) image.png",
    "deliveries/final re`port image.png",
    "./data/first re`port file.png",
    "C:\\docs\\my re`port draft.png",
  ])("does not let a spaced path consume the next directive: %s", (file) => {
    expectOrderedMediaOutputCase(`MEDIA:${file}\n${secondLine}`, [file, secondTickPath]);
  });

  it.each(["`", "``"])("keeps the next line's %s delimiter after a spaced filename", (marker) => {
    const file = `/tmp/final ${marker}report image.png`;
    const clip = "deliveries/clip.mp4";
    const line = `${marker}MEDIA:${clip}${marker}`;
    expectOrderedMediaOutputCase(`MEDIA:${file}\n${line}`, [file, clip]);
    expectOrderedMediaOutputCase(`MEDIA:${file}\r\n  ${marker} MEDIA:${clip} ${marker}  `, [
      file,
      clip,
    ]);
    expectUnrecognizedMediaTextCase(`Use ${marker}example\n${line}`);
    for (const example of [
      `${line} and more`,
      `MEDIA:${clip} ${marker}`,
      `MEDIA:${clip} ${marker} more`,
      `${marker}MEDIA:${clip}`,
      `${marker}example\n**MEDIA:${clip}**\n${marker}`,
      `Use ${marker}example\n**MEDIA:${clip}**\n${marker}`,
    ]) {
      expectParsedMediaOutputCase(`MEDIA:${file}\n${example}`, {
        text: example,
        mediaUrls: [file],
      });
    }
  });

  it.each(["`", "``"].flatMap((marker) => ["", " "].map((gap) => ({ marker, gap }))))(
    "does not pair a filename with a later example ($marker, gap='$gap')",
    ({ marker, gap }) => {
      const file = `/tmp/final ${marker}${gap}report image.png`;
      const clip = "deliveries/clip.mp4";
      const first = `MEDIA:${file}\nMEDIA:${clip}\n`;
      for (const prefix of ["Use ", "Use “", 'Use "', "Use:", "Use —", "Use «", "Use"]) {
        const example = `${prefix}${marker}example\n**MEDIA:deliveries/example.mp4**\nend${marker}`;
        expectParsedMediaOutputCase(first + example, { text: example, mediaUrls: [file, clip] });
      }
      expectOrderedMediaOutputCase(first + `${marker}MEDIA:deliveries/end.png${marker}`, [
        file,
        clip,
        "deliveries/end.png",
      ]);
      for (const opener of [`Use ${marker}`, `Use “${marker}`, `Example${marker}`, marker]) {
        const example = `${opener}\n**MEDIA:deliveries/example.mp4**\nend${marker}`;
        expectParsedMediaOutputCase(`MEDIA:${file}\n${example}`, {
          text: example,
          mediaUrls: [file],
        });
        expectParsedMediaOutputCase(first + example, { text: example, mediaUrls: [file, clip] });
      }
      const other = `/tmp/other ${marker}${gap}draft image.png`;
      expectOrderedMediaOutputCase(`MEDIA:${file}\nMEDIA:${other}`, [file, other]);
      const closing = `MEDIA:${clip}\nend${marker}`;
      expectParsedMediaOutputCase(`MEDIA:${file}\n${closing}`, {
        text: closing,
        mediaUrls: [file],
      });
    },
  );

  it("keeps a multiline example that closes outside the spaced filename", () => {
    const example = "**MEDIA:deliveries/example.mp4**\nend`";
    const result = splitMediaFromOutput(`MEDIA:/tmp/final.v1 \`draft image.png\n${example}`);
    expect(result.mediaUrls).toEqual(["/tmp/final.v1 `draft image.png"]);
    expect(result.text).toBe(example);
  });

  it("keeps the end of a multiline example separate from later inline code", () => {
    const file = "/tmp/final `report image.png";
    const example = "**MEDIA:deliveries/example.mp4**\nend`";
    expectParsedMediaOutputCase(`MEDIA:${file}\n${example}\nUse \`code\``, {
      text: `${example}\nUse \`code\``,
      mediaUrls: [file],
    });
    expectParsedMediaOutputCase(`MEDIA:${file}\n${example}\n\`MEDIA:deliveries/next.mp4\``, {
      text: example,
      mediaUrls: [file, "deliveries/next.mp4"],
    });
  });

  it("resolves a literal filename and a code opener independently in one reply", () => {
    const file = "/tmp/final `report image.png";
    const other = "/tmp/next `file image.png";
    const example = "**MEDIA:deliveries/example.mp4**\nend`";
    const first = `Example\`\n${example}`;
    const result = splitMediaFromOutput(`MEDIA:${file}\n${first}\n\nMEDIA:${other}\n${example}`);
    expect(result.mediaUrls).toEqual([file, other]);
    expect(result.text).toBe(`${first}\n\n${example}`);
  });

  it.each([1, 2, 5])("keeps a multiline example before %i code-wrapped attachments", (count) => {
    const file = "/tmp/final `report image.png";
    const example = "Use `example\n**MEDIA:deliveries/example.mp4**\nend`";
    const files = Array.from({ length: count }, (_, i) => `deliveries/next${i}.mp4`);
    const tail = files.map((url) => `\`MEDIA:${url}\``).join("\n");
    expectParsedMediaOutputCase(`MEDIA:${file}\n${example}\n${tail}`, {
      text: example,
      mediaUrls: [file, ...files],
    });
  });

  it("keeps a code example between two attachments with backticks in their names", () => {
    const file = "/work/final `report image.png";
    const other = "/work/next`file.png";
    const example = "Use `example\n**MEDIA:/work/example.mp4**\nend`";
    expectParsedMediaOutputCase(`MEDIA:${file}\n${example}\nMEDIA:"${other}"`, {
      text: example,
      mediaUrls: [file, other],
    });
    const unterminated = `Use \`example\nMEDIA:"${other}"`;
    expectParsedMediaOutputCase(`MEDIA:${file}\n${unterminated}`, {
      text: unterminated,
      mediaUrls: [file],
    });
  });

  it.each([
    ["[sample](file:///tmp/demo.png)", "file:///tmp/demo.png"],
    ["[sample](sandbox:/tmp/demo.png)", "file:///tmp/demo.png"],
    ["![sample](https://example.com/demo.png)", "https://example.com/demo.png"],
  ])("uses the same code boundaries for %s and MEDIA directives", (link, url) => {
    const file = "/tmp/final `report image.png";
    const first = `MEDIA:${file}\n`;
    const example = `Use \`example\n${link}\nend\``;
    const options = { extractMarkdownImages: true };
    expectParsedMediaOutputCase(first + example, { text: example, mediaUrls: [file] }, options);
    expectParsedMediaOutputCase(
      `${first}${link}\nUse \`example\``,
      { text: "Use `example`", mediaUrls: [file, url] },
      options,
    );
    const caption = `Use \`example\nMEDIA: See ${link}\nend\``;
    expectParsedMediaOutputCase(first + caption, { text: caption, mediaUrls: [file] }, options);
  });

  it.each([
    ["`", "``"],
    ["``", "`"],
    ["`", "````"],
  ])("keeps %s examples literal even with nested %s directives", (outer, inner) => {
    const file = `/tmp/final ${outer}report image.png`;
    const nested = `${inner}MEDIA:/tmp/example.mp4${inner}`;
    const example = `Use ${outer}example\n${nested}\nend${outer}`;
    expectParsedMediaOutputCase(`MEDIA:${file}\n${example}`, { text: example, mediaUrls: [file] });
    expectParsedMediaOutputCase(
      `MEDIA:${file}\n${example}\n${outer}MEDIA:deliveries/next.png${outer}`,
      {
        text: example,
        mediaUrls: [file, "deliveries/next.png"],
      },
    );
  });

  it.each([" and \\`", "\n\\`", " and `", " and `word` then \\`"])(
    "keeps a trailing %s from exposing a multiline example",
    (suffix) => {
      const file = "/tmp/final `report image.png";
      for (const marker of ["**", "``"]) {
        const example = `Use \`example\n${marker}MEDIA:deliveries/example.mp4${marker}\nend\`${suffix}`;
        expectParsedMediaOutputCase(`MEDIA:${file}\n${example}`, {
          text: example,
          mediaUrls: [file],
        });
      }
    },
  );

  it.each([1, 2, 3, 4])("checks %i backslashes before a disputed closing backtick", (count) => {
    const file = "/tmp/final `report image.png";
    const clip = "/tmp/clip.mp4";
    const tail = "Use " + "\\".repeat(count) + "`";
    const body = `MEDIA:${clip}\n${tail}`;
    expectParsedMediaOutputCase(
      `MEDIA:${file}\n${body}`,
      count % 2 ? { text: tail, mediaUrls: [file, clip] } : { text: body, mediaUrls: [file] },
    );
    expectUnrecognizedMediaTextCase(`Use \`example\n${body}`);
  });

  it.each([
    "Here is the next file.",
    "Here is the next file.\nMore detail.",
    "Here is the next file:",
    "Output media:",
    "Here is some MEDIA: for you",
  ])("does not change attachments when the next one has a caption: %s", (caption) => {
    const file = "/tmp/final `report image.png";
    const example = "**MEDIA:deliveries/example.mp4**\nend`";
    const input = `MEDIA:${file}\n${example}\n${caption}\n\`MEDIA:deliveries/next.png\``;
    expectParsedMediaOutputCase(input, {
      text: `${example}\n${caption}`,
      mediaUrls: [file, "deliveries/next.png"],
    });
  });

  it("tracks a local path that is also a suffix of a rejected URL", () => {
    const input = `MEDIA:http://example.com${firstTickPath} ${firstTickPath}\n${secondLine}`;
    const result = expectParsedMediaOutputCase(input, {
      mediaUrls: [firstTickPath, secondTickPath],
    });
    expect(result.rejectedMediaCount).toBe(1);
  });

  it.each(["http://example.com/a`b.png", "../a`b.png"])(
    "rejects %s without hiding the next attachment",
    (rejected) => {
      const result = expectParsedMediaOutputCase(`MEDIA:"${rejected}"\n${secondLine}`, {
        mediaUrls: [secondTickPath],
      });
      expect(result.rejectedMediaCount).toBe(1);
    },
  );

  it.each(["MEDIA: `/workspace/example.png", "MEDIA: /tmp/file.png `example"])(
    "preserves a multiline code opener after a MEDIA prefix: %s",
    (line) => {
      const example = "**MEDIA:deliveries/clip.mp4**\n`";
      const result = splitMediaFromOutput(`${line}\n${example}`);
      expect(result.mediaUrls).not.toContain("deliveries/clip.mp4");
      expect(result.text).toContain(example);
    },
  );

  it("leaves a parenthesized code example after a media path literal", () => {
    const example = "**MEDIA:deliveries/example.mp4**\n`)";
    const result = splitMediaFromOutput(`MEDIA:/tmp/preview.png (\`example\n${example}`);
    expect(result.mediaUrls).not.toContain("deliveries/example.mp4");
    expect(result.text).toContain(example);
  });

  it("retains literal backticks in separate file references on the same line", () => {
    expectOrderedMediaOutputCase('MEDIA:/tmp/a.png /tmp/b`c.png\nMEDIA:"/tmp/d`e.png"', [
      "/tmp/a.png",
      "/tmp/b`c.png",
      "/tmp/d`e.png",
    ]);
  });

  it("keeps filename backticks out of the next Markdown code span", () => {
    const first = 'MEDIA:"/tmp/a`b.png"';
    const example = "`example\n**MEDIA:deliveries/clip.mp4**\n`";
    expectParsedMediaOutputCase(`${first}\n${example}`, {
      text: example,
      mediaUrls: ["/tmp/a`b.png"],
    });
    expectOrderedMediaOutputCase(first + "\n`MEDIA:deliveries/clip.mp4`", [
      "/tmp/a`b.png",
      "deliveries/clip.mp4",
    ]);
  });

  it.each([
    "MEDIA:`/tmp/a`b.png` 'chart.png'",
    "MEDIA:'/tmp/a`b.png' `chart.png`",
    "MEDIA:`/tmp/a`b.png` `chart.png`",
  ])("keeps the next attachment and inline code after %s", (first) => {
    expectParsedMediaOutputCase(`${first}\nMEDIA:/tmp/after.png\nUse \`example\`.`, {
      text: "Use `example`.",
      mediaUrls: ["/tmp/a`b.png", "chart.png", "/tmp/after.png"],
    });
  });

  it("keeps filename backticks that close an earlier code example", () => {
    expectUnrecognizedMediaTextCase('Use `example\nMEDIA:"/tmp/a`b.png"');
    expectUnrecognizedMediaTextCase("MEDIA: `example\nMEDIA:/tmp/foo`");
    expectUnrecognizedMediaTextCase("`example\nMEDIA:/tmp/foo`");
  });

  it("accepts padded code spans only when they cover the whole line", () => {
    for (const marker of ["`", "``", "```", "````"]) {
      const line = `${marker} MEDIA:deliveries/clip.mp4 ${marker}`;
      expectAcceptedMediaPathCase("deliveries/clip.mp4", line);
      expectUnrecognizedMediaTextCase(`Example: ${line}`);
      expectUnrecognizedMediaTextCase(`~~~md\n${line}\n~~~`);
    }
  });

  it("keeps a single underscore in a directory inside a double-underscore wrapper", () => {
    expectAcceptedMediaPathCase(
      "deliveries/render_/my__clip.mp4",
      "__MEDIA:deliveries/render_/my__clip.mp4__",
    );
  });

  it("keeps wrapped MEDIA examples in prose and code, and incomplete spans, as text", () => {
    for (const line of [
      "Use **MEDIA:deliveries/clip.mp4** here.",
      "**MEDIA:deliveries/clip.mp4** with **details**",
      "_MEDIA:deliveries/my__clip.mp4_ with _details_",
      "`MEDIA:deliveries/clip.mp4` and `an example`",
      "**MEDIA:deliveries/clip.mp4*",
      "*MEDIA:deliveries/clip.mp4**",
      "    **MEDIA:deliveries/clip.mp4**",
      "``example\n**MEDIA:deliveries/clip.mp4**\n``",
      "``example\nMEDIA:deliveries/clip.mp4\n``",
      "``example\n`MEDIA:deliveries/clip.mp4`\n``",
      "```md\n`MEDIA:deliveries/clip.mp4`\n**MEDIA:deliveries/clip.mp4**\n```",
    ]) {
      expectUnrecognizedMediaTextCase(line);
    }
    expectUnrecognizedMediaTextCase("**MEDIA:deliveries/clip.mp4**", {
      extractMediaDirectives: false,
    });
  });

  const mediaPathRoots = [
    ["posix", "/fixtures/", "/"],
    ["drive", "C:\\fixtures\\", "\\"],
    ["UNC", "\\\\server\\share\\", "\\"],
    ["home", "~/fixtures/", "/"],
    ["relative", "./fixtures/", "/"],
  ] as const;

  it.each(
    mediaPathRoots.flatMap(([rootName], rootIndex) =>
      [1, 2, 3].flatMap((spaceCount) =>
        ["png", "pdf", "opus"].flatMap((extension) =>
          [1, 3].flatMap((count) => {
            const gap = " ".repeat(spaceCount);
            const urls = Array.from({ length: count }, (_, index) => {
              const [, prefix, separator] =
                mediaPathRoots[(rootIndex + index) % mediaPathRoots.length]!;
              return `${prefix}project${gap}assets${index}${separator}render${gap}drafts${index}${separator}final${gap}image${index}.${extension}`;
            });
            return [false, true].map((quoted) => ({
              name: `${rootName}, ${spaceCount} spaces, ${extension}, ${count} references, quoted=${quoted}`,
              urls,
              input: `MEDIA:${urls.map((url) => (quoted ? `"${url}"` : url)).join(" ")}`,
            }));
          }),
        ),
      ),
    ),
  )("preserves spaced media paths: $name", ({ input, urls }) => {
    expectOrderedMediaOutputCase(input, urls);
  });

  it.each([
    ["/tmp/album.v1/photo.png copy.png", "MEDIA:/tmp/album.v1/photo.png copy.png"],
    ["./screenshots/image.png", "MEDIA:./screenshots/image.png"],
    ["media/inbound/image.png", "MEDIA:media/inbound/image.png"],
    ["media://inbound/image.png", "MEDIA:media://inbound/image.png"],
    ["./screenshot.png", " MEDIA:./screenshot.png"],
    ["./screenshot.png", "  MEDIA:./screenshot.png"],
    ["./screenshot.png", "   MEDIA:./screenshot.png"],
    ["C:\\Users\\pete\\Pictures\\snap.png", "MEDIA:C:\\Users\\pete\\Pictures\\snap.png"],
    ["image.png", "MEDIA:image.png"],
    [
      "/path/to/image.png",
      'MEDIA:/path/to/image.png"}],"details":{"provider":"openai","model":"gpt-image-2"}',
    ],
    [
      "/path/to/image.png",
      String.raw`MEDIA:/path/to/image.png\"}],\"details\":{\"provider\":\"openai\"}`,
    ],
    ["/tmp/render,final.png", "MEDIA:/tmp/render,final.png"],
  ] as const)("accepts supported media path variant: %s", (expectedPath, input) => {
    expectAcceptedMediaPathCase(expectedPath, input);
  });

  it.each([
    "media://outbound/image.png",
    "media://inbound/nested%2Fimage.png",
    "media://inbound/%00.png",
    "media://inbound/image.png?token=value",
    "media://inbound/",
  ])("does not extract an invalid inbound URI: %s", (source) => {
    expectPolicyRejectedMediaUrlCase(`MEDIA:${source}`);
  });

  it.each([",", '"', "'", "\\", ")", "}", "]", "`"])(
    "preserves quoted URL suffix %s while cleaning ordinary unquoted punctuation",
    (suffix) => {
      const base = "https://example.com/video.mp4?token=ends";
      const mediaUrl = `${base}${suffix}`;
      for (const quote of ['"', "'"]) {
        expectAcceptedMediaPathCase(mediaUrl, `MEDIA:${quote}${mediaUrl}${quote}`);
      }
      expectAcceptedMediaPathCase(base, `MEDIA:${mediaUrl}`);
    },
  );

  it("does not shorten a rejected quoted URL into an accepted media reference", () => {
    const prefix = "https://example.com/video.mp4?token=";
    const mediaUrl = `${prefix}${"a".repeat(4096 - prefix.length)},`;
    expectPolicyRejectedMediaUrlCase(`MEDIA:"${mediaUrl}"`);
  });

  const nativeFilePath = path.resolve("media", "café 100% image.png");
  const nativeFileUrl = pathToFileURL(nativeFilePath).href;
  it.each([
    nativeFileUrl,
    nativeFileUrl.replace(/^file:\/\//u, "FILE:"),
    nativeFileUrl.replace(/^file:/u, "FILE:"),
    nativeFileUrl.replace(/^file:\/\//u, "file://localhost"),
    nativeFileUrl.replace(/%20/gu, " "),
  ])("preserves file URLs for native media loading: %s", (fileUrl) => {
    expectAcceptedMediaPathCase(fileUrl, `MEDIA:${fileUrl}`);
  });

  it.each([nativeFileUrl, nativeFilePath])("keeps file URL siblings separate from %s", (first) => {
    const secondPath = path.resolve("media", "second image.png");
    expectParsedMediaOutputCase(`MEDIA:${first} ${pathToFileURL(secondPath).href}`, {
      mediaUrls: [first, pathToFileURL(secondPath).href],
    });
  });

  it.each([
    [
      "quoted bare filename with spaces",
      'Generated image\nMEDIA:"render final.png"',
      ["render final.png"],
    ],
    ["unquoted bare filename with spaces", "MEDIA:render final.png", ["render final.png"]],
    [
      "bare filenames surrounding remote media",
      "MEDIA:image.png\nMEDIA:https://example.com/remote.png\nMEDIA:voice.ogg",
      ["image.png", "https://example.com/remote.png", "voice.ogg"],
    ],
  ] as const)(
    "projects every accepted media URL into ordered segments: %s",
    (_name, input, urls) => {
      const result = splitMediaFromOutput(input);

      expect(result.mediaUrls).toEqual(urls);
      expect(result.segments?.filter((segment) => segment.type === "media")).toEqual(
        urls.map((url) => ({ type: "media", url })),
      );
    },
  );

  it.each([
    ["MEDIA:/tmp/a.png /tmp/b.png", ["/tmp/a.png", "/tmp/b.png"]],
    [
      'MEDIA:"/tmp/first image.png" "/tmp/second image.png"',
      ["/tmp/first image.png", "/tmp/second image.png"],
    ],
    [
      "MEDIA:'/tmp/first image.png' '/tmp/second image.png'",
      ["/tmp/first image.png", "/tmp/second image.png"],
    ],
    [
      "MEDIA:`/tmp/first image.png` `/tmp/second image.png`",
      ["/tmp/first image.png", "/tmp/second image.png"],
    ],
    [
      'MEDIA:"/tmp/project /first image.png" "/tmp/second.png"',
      ["/tmp/project /first image.png", "/tmp/second.png"],
    ],
    ['MEDIA:"/tmp/ends" "/tmp/second.png"', ["/tmp/ends", "/tmp/second.png"]],
    ["MEDIA:media/a.png media/b.png", ["media/a.png", "media/b.png"]],
    ["MEDIA:/tmp/a.png media/b.png", ["/tmp/a.png", "media/b.png"]],
    ["MEDIA:./a.png ./b.png", ["./a.png", "./b.png"]],
    ["MEDIA:/tmp/a.png https://example.com/b.png", ["/tmp/a.png", "https://example.com/b.png"]],
    [
      "MEDIA:C:\\Users\\First Last\\workspace\\shot.png D:\\Other User\\second.png",
      ["C:\\Users\\First Last\\workspace\\shot.png", "D:\\Other User\\second.png"],
    ],
    [
      "MEDIA:C:\\Users\\First Last\\workspace\\shot.png media/second.png",
      ["C:\\Users\\First Last\\workspace\\shot.png", "media/second.png"],
    ],
    [
      "MEDIA:/tmp/project screenshots/shot.png media\\second.png",
      ["/tmp/project screenshots/shot.png", "media\\second.png"],
    ],
    ["MEDIA:C:\\Users\\First Last\\..\\secret.png D:\\safe\\second.png", ["D:\\safe\\second.png"]],
    ["MEDIA:/tmp/project screenshots/../../.env /tmp/safe/second.png", ["/tmp/safe/second.png"]],
  ] as const)("keeps separate media items on one directive line: %s", (input, mediaUrls) => {
    expectOrderedMediaOutputCase(input, mediaUrls);
  });

  it.each([
    ["MEDIA:`/tmp/a.png /tmp/b.png`", ["/tmp/a.png", "/tmp/b.png"]],
    [
      "MEDIA:`/tmp/first image.png /tmp/second image.png`",
      ["/tmp/first image.png", "/tmp/second image.png"],
    ],
  ] as const)("reads a backtick-wrapped line as main reads it: %s", (input, mediaUrls) => {
    expectParsedMediaOutputCase(input, { mediaUrls: [...mediaUrls] });
  });

  it.each([
    ['MEDIA:["/tmp/a.png","/tmp/b.png"]', ["/tmp/a.png", "/tmp/b.png"]],
    ['MEDIA: ["/tmp/a.png", "/tmp/b.png"]', ["/tmp/a.png", "/tmp/b.png"]],
    ['MEDIA:["/tmp/a.png","/tmp/b.png","/tmp/c.png"]', ["/tmp/a.png", "/tmp/b.png", "/tmp/c.png"]],
    ['MEDIA:["first.png","second.png"]', ["first.png", "second.png"]],
    [
      'MEDIA:["/tmp/first image.png","/tmp/second image.png"]',
      ["/tmp/first image.png", "/tmp/second image.png"],
    ],
    ['MEDIA:["/tmp/render,final.png","/tmp/b.png"]', ["/tmp/render,final.png", "/tmp/b.png"]],
    ['MEDIA:["/tmp/a.png"]', ["/tmp/a.png"]],
  ] as const)("attaches every reference a serialized JSON array states: %s", (input, mediaUrls) => {
    expectParsedMediaOutputCase(input, { mediaUrls: [...mediaUrls] });
  });

  it("separates every quoted member of a list, bare filenames included", () => {
    for (const [input, mediaUrls] of [
      ['MEDIA:"/tmp/first.png" "second.png"', ["/tmp/first.png", "second.png"]],
      ['MEDIA:"second.png" "/tmp/first.png"', ["second.png", "/tmp/first.png"]],
      ['MEDIA:"first.png" "second.png"', ["first.png", "second.png"]],
      ["MEDIA:'/tmp/first.png' 'second.png'", ["/tmp/first.png", "second.png"]],
      ["MEDIA:`report.pdf` `chart.png`", ["report.pdf", "chart.png"]],
      ["MEDIA:`first image.png` `second image.png`", ["first image.png", "second image.png"]],
      ['MEDIA:`report.pdf` "/tmp/chart.png"', ["report.pdf", "/tmp/chart.png"]],
      ['MEDIA:`"first.png" "second.png"', ["first.png", "second.png"]],
      ["MEDIA:`/tmp/a`b.png`,`/tmp/next.png`", ["/tmp/a`b.png", "/tmp/next.png"]],
      ['MEDIA:"/tmp/a.png" "b.png" "c.png"', ["/tmp/a.png", "b.png", "c.png"]],
    ] as const) {
      expectParsedMediaOutputCase(input, { mediaUrls: [...mediaUrls] });
    }
    expectParsedMediaOutputCase('MEDIA:"/tmp/first.png"\nMEDIA:"second.png"', {
      mediaUrls: ["/tmp/first.png", "second.png"],
    });
    expectParsedMediaOutputCase('MEDIA:"/tmp/first.png" "second"', {
      mediaUrls: ["/tmp/first.png"],
      text: '"second"',
    });
    expectParsedMediaOutputCase("MEDIA:`/tmp/first.png` `second`", {
      mediaUrls: ["/tmp/first.png"],
      text: "`second`",
    });
  });

  it("separates quoted references that a comma divides", () => {
    expectParsedMediaOutputCase("MEDIA:/tmp/first.png, /tmp/second.png", {
      mediaUrls: ["/tmp/first.png", "/tmp/second.png"],
    });
    for (const [input, mediaUrls] of [
      [
        'MEDIA:"/tmp/first image.png", "/tmp/second image.png"',
        ["/tmp/first image.png", "/tmp/second image.png"],
      ],
      ['MEDIA:"/tmp/a.png","/tmp/b.png"', ["/tmp/a.png", "/tmp/b.png"]],
      ['MEDIA:"/tmp/first.png", "second.png"', ["/tmp/first.png", "second.png"]],
      ["MEDIA:'/tmp/a.png', '/tmp/b.png'", ["/tmp/a.png", "/tmp/b.png"]],
      ['MEDIA:"/tmp/a.png", "b.png", "c.png"', ["/tmp/a.png", "b.png", "c.png"]],
    ] as const) {
      expectParsedMediaOutputCase(input, { mediaUrls: [...mediaUrls] });
    }
    expectParsedMediaOutputCase('MEDIA:"/tmp/first.png", "second"', {
      mediaUrls: ["/tmp/first.png"],
      text: '"second"',
    });
    expectAcceptedMediaPathCase("/tmp/Hello, World.png", 'MEDIA:"/tmp/Hello, World.png"');
    expectParsedMediaOutputCase('MEDIA:"/tmp/first.png", the picture above', {
      mediaUrls: ["/tmp/first.png"],
    });
    expectParsedMediaOutputCase("MEDIA:'/tmp/Students', 2024/album.png' '/tmp/second.png'", {
      mediaUrls: ["/tmp/Students', 2024/album.png", "/tmp/second.png"],
    });
    expectParsedMediaOutputCase("MEDIA:'/tmp/Students', 2024/album.png', '/tmp/second.png'", {
      mediaUrls: ["/tmp/Students', 2024/album.png", "/tmp/second.png"],
    });
    expectAcceptedMediaPathCase(
      "/tmp/Students', 2024/album.png",
      "MEDIA:'/tmp/Students', 2024/album.png'",
    );
  });

  it.each([
    'MEDIA:"first.png," "second.png,"',
    "MEDIA:'first.png,' 'second.png,'",
    'MEDIA:"first" "second.png,"',
  ] as const)("keeps an all-rejected quoted list as text: %s", (input) => {
    expectUnrecognizedMediaTextCase(input);
  });

  it("keeps a quoted list whose every member is rejected as text", () => {
    for (const input of [
      'MEDIA:"first.png," "second"',
      'MEDIA:"first" "second"',
      "MEDIA:'first.png,' 'second'",
    ] as const) {
      expectUnrecognizedMediaTextCase(input);
    }
    expectParsedMediaOutputCase('MEDIA:"/tmp/first.png" "second,"', {
      mediaUrls: ["/tmp/first.png"],
      text: '"second,"',
    });
    expectParsedMediaOutputCase('MEDIA:"first.png" "second.png,"', {
      mediaUrls: ["first.png"],
      text: '"second.png,"',
    });
    expectRejectedMediaPathCase('MEDIA:"../../a" "../../b"');
    expectPolicyRejectedMediaUrlCase('MEDIA:"http://evil.example/x.png" "y.png,"');
    expectPolicyRejectedMediaUrlCase('MEDIA:"http://evil.example/x.png" "y"');
  });

  it("keeps a quoted reference whole when its own value contains that quote", () => {
    for (const [input, expected] of [
      [
        "MEDIA:'https://example.com/video.mp4?token=it's' /tmp/second.png",
        ["https://example.com/video.mp4?token=it's", "/tmp/second.png"],
      ],
      [
        'MEDIA:"https://example.com/video.mp4?token=it\'s" /tmp/second.png',
        ["https://example.com/video.mp4?token=it's", "/tmp/second.png"],
      ],
      [
        "MEDIA:'https://example.com/video.mp4?token=it'\\''s' /tmp/second.png",
        ["https://example.com/video.mp4?token=it'\\''s", "/tmp/second.png"],
      ],
      [
        "MEDIA:'https://example.com/video.mp4?token=it's' '/tmp/second.png'",
        ["https://example.com/video.mp4?token=it's", "/tmp/second.png"],
      ],
      [
        'MEDIA:"https://example.com/video.mp4?token=it\'s" "/tmp/second.png"',
        ["https://example.com/video.mp4?token=it's", "/tmp/second.png"],
      ],
    ] as const) {
      expectOrderedMediaOutputCase(input, expected);
    }
  });

  it("keeps a quoted reference whole when its own value holds that quote and whitespace", () => {
    for (const [input, expected] of [
      ["MEDIA:'/tmp/team's.v1 final/image.png'", ["/tmp/team's.v1 final/image.png"]],
      [
        "MEDIA:'/tmp/team's.v1 final/image.png' '/tmp/second.png'",
        ["/tmp/team's.v1 final/image.png", "/tmp/second.png"],
      ],
    ] as const) {
      expectOrderedMediaOutputCase(input, expected);
    }
  });

  it.each([
    ["MEDIA:'/tmp/parents' photos/photo.png'", ["/tmp/parents' photos/photo.png"]],
    ['MEDIA:"/tmp/parents" photos/photo.png"', ['/tmp/parents" photos/photo.png']],
    [
      "MEDIA:'/tmp/parents' photos/photo.png' '/tmp/second.png'",
      ["/tmp/parents' photos/photo.png' '/tmp/second.png"],
    ],
  ] as const)(
    "keeps an inner quote followed by whitespace inside one quoted reference: %s",
    (input, mediaUrls) => {
      expectOrderedMediaOutputCase(input, mediaUrls);
    },
  );

  it.each([
    ["MEDIA:/tmp/album 'best' photos/image.png", ["/tmp/album 'best' photos/image.png"]],
    ['MEDIA:/tmp/album "best" photos/image.png', ['/tmp/album "best" photos/image.png']],
    [
      "MEDIA:/tmp/album 'best' photos/image.png /tmp/second.png",
      ["/tmp/album 'best' photos/image.png", "/tmp/second.png"],
    ],
    ["MEDIA:/tmp/album 'best/photos' final.png", ["/tmp/album 'best/photos' final.png"]],
    ['MEDIA:/tmp/album "best/photos" final.png', ['/tmp/album "best/photos" final.png']],
    [
      "MEDIA:/tmp/album 'best/photos' final.png /tmp/second.png",
      ["/tmp/album 'best/photos' final.png", "/tmp/second.png"],
    ],
    [
      "MEDIA:/tmp/album 'best'/final.png '/tmp/second.png'",
      ["/tmp/album 'best'/final.png", "/tmp/second.png"],
    ],
    [
      "MEDIA:/tmp/album 'best' photos/image.png '/tmp/second.png'",
      ["/tmp/album 'best' photos/image.png", "/tmp/second.png"],
    ],
  ] as const)("keeps a quoted fragment inside one unquoted reference: %s", (input, mediaUrls) => {
    expectOrderedMediaOutputCase(input, mediaUrls);
  });

  it("keeps a quoted relative reference separate from the quoted reference before it", () => {
    expectOrderedMediaOutputCase('MEDIA:"/tmp/first image.png" "media/second image.png"', [
      "/tmp/first image.png",
      "media/second image.png",
    ]);
  });

  it("keeps a trailing quote pair inside one quoted reference", () => {
    expectParsedMediaOutputCase('MEDIA:"https://example.com/video.mp4?token=ends"""', {
      mediaUrls: ['https://example.com/video.mp4?token=ends""'],
    });
  });

  it.each([
    ["MEDIA:'/tmp/photo.png", ["/tmp/photo.png"]],
    ['MEDIA:"/tmp/photo.png', ["/tmp/photo.png"]],
    ["MEDIA:`/tmp/photo.png", ["/tmp/photo.png"]],
    ["MEDIA:/tmp/photo.png'", ["/tmp/photo.png"]],
    ["MEDIA:/tmp/photo.png '/tmp/second.png", ["/tmp/photo.png", "/tmp/second.png"]],
    ["MEDIA:'/tmp/first.png' \"/tmp/second.png'", ["/tmp/first.png' \"/tmp/second.png"]],
    ["MEDIA:' /tmp/photo.png'", ["/tmp/photo.png"]],
    ["MEDIA:/tmp/album 'best/photos' final.png'", ["/tmp/album 'best/photos' final.png"]],
  ] as const)("reads a payload with an unclosed quote as main reads it: %s", (input, mediaUrls) => {
    expectParsedMediaOutputCase(input, { mediaUrls });
  });

  it.each(["MEDIA:'", "MEDIA:''", "MEDIA:'' ''", "MEDIA:'a 'a 'a"])(
    "keeps a payload whose quotes never pair as text: %s",
    (input) => {
      expectParsedMediaOutputCase(input, { mediaUrls: undefined, text: input });
    },
  );

  it("keeps a quote-heavy payload without closing delimiters as text", () => {
    const payload = "'a ".repeat(32_000).trimEnd();
    expectParsedMediaOutputCase(`MEDIA:${payload}`, {
      mediaUrls: undefined,
      text: `MEDIA:${payload}`,
    });
  });

  it("preserves quoted punctuation when a reference shares the line with another one", () => {
    const base = "https://example.com/video.mp4?token=ends";
    for (const suffix of [",", ")", "]", "\\"]) {
      const signed = `${base}${suffix}`;
      for (const quote of ['"', "'"]) {
        expectParsedMediaOutputCase(`MEDIA:${quote}${signed}${quote} /tmp/second.png`, {
          mediaUrls: [signed, "/tmp/second.png"],
        });
      }
    }
    expectParsedMediaOutputCase('MEDIA:"/tmp/first image.png," "/tmp/second.png"', {
      mediaUrls: ["/tmp/first image.png,", "/tmp/second.png"],
    });
  });

  it.each([
    "MEDIA:../../../etc/passwd",
    "MEDIA:../../.env",
    'MEDIA:"../../.env)"',
    "MEDIA:~user/Pictures/My File.png",
    "MEDIA:~/Pictures/../../.ssh/id_rsa",
    "MEDIA:./foo/../../../etc/shadow",
    "MEDIA:C:\\Users\\First Last\\..\\secret.png",
    "MEDIA:/tmp/project screenshots/../../.env",
    "MEDIA:file:///tmp/../secret.png",
  ] as const)("rejects traversal and unsupported home-dir path: %s", (input) => {
    expectRejectedMediaPathCase(input);
  });

  it("does not absorb an unsafe remote URL into a spaced local media path", () => {
    expectParsedMediaOutputCase(
      "MEDIA:C:\\Users\\First Last\\workspace\\shot.png https://127.0.0.1/secret.png",
      {
        mediaUrls: ["C:\\Users\\First Last\\workspace\\shot.png"],
        text: "",
      },
    );
  });

  it.each([
    "MEDIA:http://example.com/a.png",
    'MEDIA:"http://example.com/a.png)"',
    "MEDIA:https://intranet/a.png",
    "MEDIA:https://printer/a.png",
    "MEDIA:https://localhost/a.png",
    "MEDIA:https://localhost../a.png",
    "MEDIA:https://127.0.0.1/a.png",
    'MEDIA:"https://127.0.0.1/a.png)"',
    "MEDIA:https://127.0.0.1../a.png",
    "MEDIA:https://169.254.169.254/latest/meta-data",
    'MEDIA:"https://169.254.169.254/a.png)"',
    "MEDIA:https://[::1]/a.png",
    "MEDIA:https://[fe80::1]/a.png",
    "MEDIA:https://[fd00::1]/a.png",
    "MEDIA:https://[fd00:ec2::254]/a.png",
    "MEDIA:https://[::ffff:127.0.0.1]/a.png",
    "MEDIA:https://[64:ff9b::169.254.169.254]/a.png",
    "MEDIA:https://metadata.google.internal/a.png",
    "MEDIA:https://metadata.google.internal../a.png",
    "MEDIA:https://example..com/a.png",
    "MEDIA:https://media.local/a.png",
    "MEDIA:https://user:synthetic-password@example.com/a.png",
  ] as const)("rejects unsafe remote media URL: %s", (input) => {
    expectPolicyRejectedMediaUrlCase(input);
  });

  it.each(["https://[2606:4700::1111]/a.png", "https://[2001:4860:4860::8888]/a.png"] as const)(
    "accepts public IPv6 remote media URL: %s",
    (url) => {
      expectParsedMediaOutputCase(`MEDIA:${url}`, { mediaUrls: [url], text: "" });
    },
  );

  it.each([
    {
      name: "detects audio_as_voice tag and strips it",
      input: "Hello [[audio_as_voice]] world",
      expected: { audioAsVoice: true, text: "Hello world" },
    },
    {
      name: "extracts an indented paragraph continuation outside a code block",
      input: "Caption\n    MEDIA:https://example.com/a.png",
      expected: { text: "Caption", mediaUrls: ["https://example.com/a.png"] },
    },
    {
      name: "keeps MEDIA mentions in prose",
      input: "The MEDIA: tag fails to deliver",
      expected: { mediaUrls: undefined, text: "The MEDIA: tag fails to deliver" },
    },
    {
      name: "rejects bare words without file extensions",
      input: "MEDIA:screenshot",
      expected: { mediaUrls: undefined, text: "MEDIA:screenshot" },
    },
    {
      name: "keeps audio_as_voice detection stable across calls",
      input: "Hello [[audio_as_voice]]",
      expected: { audioAsVoice: true, text: "Hello" },
      assertStable: true,
    },
  ] as const)("$name", ({ input, expected, assertStable }) => {
    expectParsedMediaOutputCase(input, expected);
    if (assertStable) {
      expectStableAudioAsVoiceDetectionCase(input);
    }
  });

  it("returns ordered text and media segments while ignoring fenced MEDIA lines", () => {
    const result = splitMediaFromOutput(
      "Before\nMEDIA:https://example.com/a.png\n```text\nMEDIA:https://example.com/ignored.png\n```\nAfter",
    );

    expect(result.segments).toEqual([
      { type: "text", text: "Before" },
      { type: "media", url: "https://example.com/a.png" },
      { type: "text", text: "```text\nMEDIA:https://example.com/ignored.png\n```\nAfter" },
    ]);
  });

  it.each([
    {
      name: "a marker carrying trailing text",
      separator: "\n",
      lines: ["```python", "value = 'a  b'", "``` not a close", "other = 'c  d'", "```"],
    },
    {
      name: "an unclosed fence",
      separator: "\n",
      lines: ["```python", "value = 'a  b'", "other = 'c  d'"],
    },
    {
      name: "an indented closing fence",
      separator: "\n",
      lines: ["```python", "value = 'a  b'", "   ```"],
    },
    {
      name: "a four-space indented block",
      separator: "\n\n",
      lines: ["    MEDIA:https://example.com/literal.png", "    literal = 'a  b'"],
    },
    {
      name: "an indented block inside a list",
      separator: "\n\n",
      lines: ["- Example", "", "      MEDIA:https://example.com/literal.png"],
    },
    {
      name: "a tab-indented block",
      separator: "\n\n",
      lines: ["\tMEDIA:https://example.com/literal.png", "\tliteral = 'a  b'"],
    },
  ])("preserves canonical code examples with $name", ({ lines, separator }) => {
    const code = lines.join("\n");

    expectParsedMediaOutputCase(`MEDIA:https://example.com/a.png${separator}${code}`, {
      text: code,
      mediaUrls: ["https://example.com/a.png"],
    });
    expectParsedMediaOutputCase(
      `[[audio_as_voice]]\nMEDIA:https://example.com/a.png${separator}${code}`,
      {
        text: code,
        mediaUrls: ["https://example.com/a.png"],
        audioAsVoice: true,
      },
    );
  });

  const extractMarkdownImages = { extractMarkdownImages: true } as const;
  const formattedMediaReply = [
    "Here is the code.",
    "",
    "```python",
    "def summarize(rows):",
    "    totals = {}",
    "    for row in rows:",
    "        totals[row] = 1",
    "    return totals",
    "```",
    "",
    "The attachment is ready.",
  ].join("\n");

  it.each([
    {
      name: "a MEDIA directive",
      input: `${formattedMediaReply}\n\nMEDIA:https://example.com/config.png`,
      mediaUrl: "https://example.com/config.png",
      options: undefined,
      audioAsVoice: undefined,
    },
    {
      name: "an extracted Markdown image",
      input: `${formattedMediaReply}\n\n![chart](https://example.com/chart.png)`,
      mediaUrl: "https://example.com/chart.png",
      options: extractMarkdownImages,
      audioAsVoice: undefined,
    },
    {
      name: "an audio directive and media",
      input: `[[audio_as_voice]]\n${formattedMediaReply}\n\nMEDIA:https://example.com/recording.ogg`,
      mediaUrl: "https://example.com/recording.ogg",
      options: undefined,
      audioAsVoice: true,
    },
  ])("preserves code indentation and paragraph breaks with $name", (testCase) => {
    expectParsedMediaOutputCase(
      testCase.input,
      {
        text: formattedMediaReply,
        mediaUrls: [testCase.mediaUrl],
        ...(testCase.audioAsVoice ? { audioAsVoice: true } : {}),
      },
      testCase.options,
    );
  });

  it("keeps markdown image urls as text by default", () => {
    const input = "Caption\n\n![chart](https://example.com/chart.png)";
    expectUnrecognizedMediaTextCase(input);
  });

  it.each([
    [
      "paragraph captions",
      "Caption\n\n![chart](https://example.com/chart.png)",
      "Caption",
      ["https://example.com/chart.png"],
    ],
    [
      "inline captions",
      "Look ![chart](https://example.com/chart.png) now",
      "Look now",
      ["https://example.com/chart.png"],
    ],
    [
      "blockquote inline semantics",
      '> <span title="![chart](https://example.com/chart.png)"\n> caption',
      '> <span title=""\n> caption',
      ["https://example.com/chart.png"],
    ],
    [
      "an image after an identical code example",
      "> `![chart](https://example.com/chart.png)` ![chart](https://example.com/chart.png)",
      "> `![chart](https://example.com/chart.png)`",
      ["https://example.com/chart.png"],
    ],
    [
      "multiple image order",
      "Before\n![one](https://example.com/one.png)\nMiddle\n![two](https://example.com/two.png)\nAfter",
      "Before\nMiddle\nAfter",
      ["https://example.com/one.png", "https://example.com/two.png"],
    ],
    [
      "title suffixes",
      'Caption ![chart](https://example.com/chart.png "Quarterly chart")',
      "Caption",
      ["https://example.com/chart.png"],
    ],
    [
      "balanced parentheses",
      "Chart ![img](https://example.com/a_(1).png) now",
      "Chart now",
      ["https://example.com/a_(1).png"],
    ],
    [
      "balanced destination punctuation",
      "![chart](https://example.com/render?label=(chart))",
      "",
      ["https://example.com/render?label=(chart)"],
    ],
  ] as const)("extracts Markdown images with %s", (_name, input, text, mediaUrls) => {
    expectParsedMediaOutputCase(input, { text, mediaUrls }, extractMarkdownImages);
  });

  it.each([undefined, false, true])(
    "extracts only exact allowlisted Markdown image targets (extractMarkdownImages=%s)",
    (extractImages) => {
      expectParsedMediaOutputCase(
        "Before ![selected](/tmp/selected.png) after ![remote](https://example.com/remote.png)",
        {
          text: "Before after ![remote](https://example.com/remote.png)",
          mediaUrls: ["file:///tmp/selected.png"],
        },
        {
          extractMarkdownImages: extractImages,
          markdownImageAllowlist: ["file:///tmp/selected.png"],
        },
      );
    },
  );

  it.each([undefined, false, true])(
    "keeps images literal for an empty allowlist (extractMarkdownImages=%s)",
    (extractImages) => {
      const input = "Before ![chart](https://example.com/chart.png) after";
      expect(
        splitMediaFromOutput(input, {
          extractMarkdownImages: extractImages,
          markdownImageAllowlist: [],
        }),
      ).toEqual({ text: input, segments: [{ type: "text", text: input }] });
    },
  );

  it("selects an explicitly allowlisted file URL", () => {
    const url = "file:///tmp/selected.png";
    expectParsedMediaOutputCase(
      `Before ![selected](${url}) after`,
      { text: "Before after", mediaUrls: [url] },
      { markdownImageAllowlist: [url] },
    );
  });

  it("does not recursively parse nested image labels", () => {
    const nested = "![".repeat(4_000) + "x" + "](x)".repeat(4_000);
    const url = "https://example.com/chart.png";
    const startedAt = performance.now();
    expectParsedMediaOutputCase(
      `${nested}\n![chart](${url})`,
      { text: nested, mediaUrls: [url] },
      extractMarkdownImages,
    );
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("keeps nested labels within reference images literal", () => {
    const input =
      "![![nested](https://example.com/nested.png)][outer]\n\n[outer]: https://example.com/outer.png";
    expectUnrecognizedMediaTextCase(input, extractMarkdownImages);
  });

  it("applies the image allowlist to complete multiline spans", () => {
    const selected = "file:///tmp/selected.png";
    const unselected = "![other](\nhttps://example.com/other.png\n)";
    expect(
      splitMediaFromOutput(`![selected](\n${selected}\n)\n${unselected}`, {
        markdownImageAllowlist: [selected],
        preserveTrailingWhitespace: true,
      }),
    ).toMatchObject({ text: unselected, mediaUrls: [selected] });
  });

  it.each([
    ["inline code", "Use `![chart](https://example.com/chart.png)` as an example."],
    ["escaped syntax", "\\![chart](https://example.com/chart.png)"],
    ["indented code", "    ![chart](https://example.com/chart.png)"],
    ["multiline inline code", "``example\n![chart](https://example.com/chart.png)\n``"],
  ])("keeps Markdown image syntax literal in %s", (_name, input) => {
    expectUnrecognizedMediaTextCase(input, extractMarkdownImages);
  });

  it.each(["\n", "\r\n", "\r"])("keeps fenced MEDIA literal across %j line endings", (newline) => {
    const code = ["```txt", "MEDIA:/tmp/literal.png", "  value  ", "```"].join(newline);
    const result = splitMediaFromOutput(`${code}${newline}MEDIA:/tmp/real.png${newline}`, {
      preserveTrailingWhitespace: true,
    });
    expect(result.mediaUrls).toEqual(["/tmp/real.png"]);
    expect(result.text).toBe(`${code}${newline}`);
    expect(result.segments).toEqual([
      { type: "text", text: `${code}${newline}` },
      { type: "media", url: "/tmp/real.png" },
    ]);
  });

  it("keeps mixed source separators around MEDIA directives", () => {
    const caption = "Caption\r\n```txt\nMEDIA:/tmp/literal.png\r  value  \r\n```";
    const result = splitMediaFromOutput(`MEDIA:/tmp/real.png\r${caption}`, {
      preserveTrailingWhitespace: true,
    });
    expect(result.mediaUrls).toEqual(["/tmp/real.png"]);
    expect(result.text).toBe(caption);
    expect(result.segments).toEqual([
      { type: "media", url: "/tmp/real.png" },
      { type: "text", text: caption },
    ]);
  });

  it.each([
    ["\n", "\r"],
    ["\n", "\r\n"],
    ["\r", "\n"],
    ["\r", "\r\n"],
    ["\r\n", "\n"],
    ["\r\n", "\r"],
  ])(
    "keeps the caption separator %j before a removed MEDIA line ending in %j",
    (captionEnd, mediaEnd) => {
      const result = splitMediaFromOutput(`Caption${captionEnd}MEDIA:/tmp/real.png${mediaEnd}`, {
        preserveTrailingWhitespace: true,
      });
      expect(result.mediaUrls).toEqual(["/tmp/real.png"]);
      expect(result.text).toBe(`Caption${captionEnd}`);
      expect(result.segments).toEqual([
        { type: "text", text: `Caption${captionEnd}` },
        { type: "media", url: "/tmp/real.png" },
      ]);

      const stripped = splitMediaFromOutput(
        `MEDIA:/tmp/real.png\nCaption${captionEnd}MEDIA:../blocked.png${mediaEnd}Tail`,
        { preserveTrailingWhitespace: true },
      );
      expect(stripped.mediaUrls).toEqual(["/tmp/real.png"]);
      expect(stripped.text).toBe(`Caption${captionEnd}Tail`);
      expect(stripped.segments).toEqual([
        { type: "media", url: "/tmp/real.png" },
        { type: "text", text: `Caption${captionEnd}Tail` },
      ]);
    },
  );

  it.each([
    "![x](file:///etc/passwd)",
    "![x](/var/run/secrets/kubernetes.io/serviceaccount/token)",
    "![x](C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts)",
    "![x](http://example.com/a.png)",
    "![x](https://127.0.0.1/a.png)",
  ] as const)("does not lift local markdown image target: %s", (input) => {
    expectUnrecognizedMediaTextCase(input, extractMarkdownImages);
  });

  it("does not lift markdown image urls that fail media validation", () => {
    const longUrl = `![x](https://example.com/${"a".repeat(4097)}.png)`;

    expectUnrecognizedMediaTextCase(longUrl, extractMarkdownImages);
  });

  it("leaves very long markdown-image candidate lines as text", () => {
    const input = `${"prefix ".repeat(3000)}![x](https://example.com/image.png)`;

    expectUnrecognizedMediaTextCase(input, extractMarkdownImages);
  });

  it.each(["a* ", "] "])(
    "extracts images after oversized delimiter-heavy prose (%s)",
    (delimiter) => {
      const prose = delimiter.repeat(40_000);
      const url = "https://example.com/image.png";
      const startedAt = performance.now();
      expectParsedMediaOutputCase(
        `${prose}\n![image](${url})`,
        { text: prose.trimEnd(), mediaUrls: [url] },
        extractMarkdownImages,
      );
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    },
  );
});

describe("explicit Markdown file attachments", () => {
  it("lifts a linked ZIP into the same attachment path as MEDIA", () => {
    expect(
      splitMediaFromOutput("Download:\n\n[**Download ZIP**](file:///workspace/output/final.zip)"),
    ).toMatchObject({
      text: "Download:",
      mediaUrls: ["file:///workspace/output/final.zip"],
    });
  });

  it("lifts a standalone sandbox link from a Codex-runtime CSV reply", () => {
    expect(
      splitMediaFromOutput(
        "[Download store-c-cancelled.csv](sandbox:/workspace/reports/store-c-cancelled.csv)\n\nSaved as `reports/store-c-cancelled.csv`.",
      ),
    ).toMatchObject({
      text: "Saved as `reports/store-c-cancelled.csv`.",
      mediaUrls: ["file:///workspace/reports/store-c-cancelled.csv"],
    });
  });

  it.each(["\n", "\r\n", "\r"])("lifts a standalone link after a %j line break", (newline) => {
    expect(
      splitMediaFromOutput(`Export ready${newline}[Download](file:///workspace/export.csv)`),
    ).toMatchObject({ text: "Export ready", mediaUrls: ["file:///workspace/export.csv"] });
  });

  it("lifts a standalone linked HTML page so the attachment policy decides", () => {
    expect(
      splitMediaFromOutput("Report:\n[report](file:///tmp/openclaw/report.html#summary)").mediaUrls,
    ).toEqual(["file:///tmp/openclaw/report.html#summary"]);
  });

  it.each([
    "Added entry to [stack.toml](file:///srv/app/stack.toml).",
    "verified ([status.json](file:///srv/app/status.json), [OPS.md](file:///srv/app/OPS.md)):",
    "Saved [orders.csv](sandbox:/workspace/reports/orders.csv) here.",
    "- [notes.md](file:///srv/app/notes.md)",
    "See **[Download ZIP](file:///workspace/report.zip)** for the full report.",
  ])("keeps an inline file citation as authored text: %s", (text) => {
    const parsed = splitMediaFromOutput(text);
    expect(parsed.text).toBe(text);
    expect(parsed.mediaUrls).toBeUndefined();
    expect(parsed.rejectedMediaCount).toBeUndefined();
  });

  it("lifts only the standalone link when a reply both cites and sends files", () => {
    const text = [
      "I updated [stack.toml](file:///srv/app/stack.toml) and wrote the export.",
      "",
      "[Download export.zip](file:///srv/app/export.zip)",
    ].join("\n");
    expect(splitMediaFromOutput(text)).toMatchObject({
      text: "I updated [stack.toml](file:///srv/app/stack.toml) and wrote the export.",
      mediaUrls: ["file:///srv/app/export.zip"],
    });
  });

  it("still attaches a MEDIA line beside an inline citation", () => {
    expect(
      splitMediaFromOutput(
        "Built from [main.ts](file:///srv/app/main.ts).\nMEDIA:/srv/app/out/report.pdf",
      ),
    ).toMatchObject({
      text: "Built from [main.ts](file:///srv/app/main.ts).",
      mediaUrls: ["/srv/app/out/report.pdf"],
    });
  });

  it("keeps selected file links and their nested images as authored text", () => {
    const text =
      "[![preview](https://example.com/p.png)](file:///ws/a.html)  [Data](file:///ws/b.csv)\n## Next";
    expect(
      splitMediaFromOutput(text, {
        extractMarkdownImages: true,
        keepFileLink: (destination) => destination.endsWith(".html"),
      }),
    ).toMatchObject({
      mediaUrls: ["file:///ws/b.csv"],
      segments: [
        { type: "text", text: "[![preview](https://example.com/p.png)](file:///ws/a.html)" },
        { type: "media", url: "file:///ws/b.csv" },
        { type: "text", text: "## Next" },
      ],
    });
  });

  it("lifts a sandbox path link like the matching file link", () => {
    expect(
      splitMediaFromOutput("Saved:\n[orders.csv](sandbox:/workspace/reports/orders.csv)"),
    ).toMatchObject({
      text: "Saved:",
      mediaUrls: ["file:///workspace/reports/orders.csv"],
    });
  });

  it.each([
    "`[ZIP](file:///workspace/output/final.zip)`",
    "[ZIP](sandbox:relative/final.zip)",
    "[ZIP](sandbox://host/final.zip)",
    "```md\n[ZIP](file:///workspace/output/final.zip)\n```",
    "    [ZIP](file:///workspace/output/final.zip)",
    "\\[ZIP](file:///workspace/output/final.zip)",
    "![image](file:///workspace/output/final.png)",
    "[ZIP](https://example.com/final.zip)",
  ])("preserves non-attachment text: %s", (text) => {
    expect(splitMediaFromOutput(text)).toMatchObject({ text });
    expect(splitMediaFromOutput(text).mediaUrls).toBeUndefined();
  });

  it("removes emphasis belonging only to a linked attachment", () => {
    const url = "file:///workspace/report.zip";
    const parsed = splitMediaFromOutput(`**[Download ZIP](${url})**\nSee the **full report**.`);
    expect(parsed.segments).toEqual([
      { type: "media", url },
      { type: "text", text: "See the **full report**." },
    ]);
  });

  it("does not extract links while selecting tool-owned images", () => {
    const text = "[ZIP](file:///workspace/output/final.zip)";
    expect(splitMediaFromOutput(text, { extractMediaDirectives: false })).toEqual({ text });
  });
});

it("lets a Markdown file link own its nested image without overlapping extraction", () => {
  const parsed = splitMediaFromOutput(
    "[![preview](https://example.com/preview.png)](file:///workspace/report.zip)",
    { extractMarkdownImages: true },
  );
  expect(parsed.mediaUrls).toEqual(["file:///workspace/report.zip"]);
  expect(parsed.text).toBe("");
});

it("parses long media directive lists without exceeding the function argument limit", () => {
  const count = 150_000;
  const result = splitMediaFromOutput(`MEDIA:${"/x ".repeat(count)}/last`);
  expect(result.mediaUrls).toHaveLength(count + 1);
  expect(result.mediaUrls?.at(-1)).toBe("/last");
  expect(result.segments?.at(-1)).toEqual({ type: "media", url: "/last" });
});

describe("stripMatchingMediaDirectives", () => {
  it("keeps separate targets when the first and last paths in a mixed list are quoted", () => {
    const input =
      'MEDIA:"/tmp/README" /tmp/saved.png images/a.png "https://example.com/other.png?sig=abc,"';
    const remote = "https://example.com/other.png?sig=abc,";
    expect(splitMediaFromOutput(input).mediaUrls).toEqual([
      "/tmp/README",
      "/tmp/saved.png",
      "images/a.png",
      remote,
    ]);
    for (const line of [input, input + "  "]) {
      const result = stripMatchingMediaDirectives(line, (url) => url === "/tmp/saved.png");
      expect(result.stripped).toBe(true);
      expect(splitMediaFromOutput(result.text)).toMatchObject({
        text: "",
        mediaUrls: ["/tmp/README", "images/a.png", remote],
      });
    }
  });

  it("preserves exact quoting and trailing punctuation on surviving references", () => {
    const exactCases: ReadonlyArray<
      readonly [
        input: string,
        stripUrl: string,
        expectedText: string | undefined,
        reparsed: Record<string, unknown>,
      ]
    > = [
      [
        'MEDIA:"/tmp/README" /tmp/saved.png images/a.png /tmp/c.png',
        "/tmp/saved.png",
        undefined,
        { text: "", mediaUrls: ["/tmp/README", "images/a.png", "/tmp/c.png"] },
      ],
      [
        'MEDIA:`"https://example.com/keep.png?sig=abc," /tmp/saved.png`',
        "/tmp/saved.png",
        undefined,
        { text: "", mediaUrls: ["https://example.com/keep.png?sig=abc,"] },
      ],
      [
        'MEDIA:/tmp/saved.png "/tmp/a.png" /tmp/b.png "/tmp/c.png"',
        "/tmp/saved.png",
        undefined,
        { text: "", mediaUrls: ["/tmp/a.png", "/tmp/b.png", "/tmp/c.png"] },
      ],
      [
        'Final C\nMEDIA:"/tmp/chart.png" "https://example.com/other.png?sig=abc,"',
        "/tmp/chart.png",
        'Final C\nMEDIA:"https://example.com/other.png?sig=abc,"',
        { text: "Final C", mediaUrls: ["https://example.com/other.png?sig=abc,"] },
      ],
      [
        'MEDIA:["/tmp/chart.png", "https://example.com/other.png?sig=abc,"]',
        "/tmp/chart.png",
        'MEDIA:"https://example.com/other.png?sig=abc,"',
        { text: "", mediaUrls: ["https://example.com/other.png?sig=abc,"] },
      ],
      [
        "MEDIA:`/tmp/chart.png` `https://example.com/other.png?sig=abc,`",
        "/tmp/chart.png",
        undefined,
        { text: "", mediaUrls: ["https://example.com/other.png?sig=abc,"] },
      ],
      [
        'MEDIA:"/tmp/chart.png" `second.png` `third.png`',
        "/tmp/chart.png",
        undefined,
        { text: "", mediaUrls: ["second.png", "third.png"] },
      ],
      [
        'MEDIA:"/tmp/strip.png" "../secret.txt"',
        "/tmp/strip.png",
        'MEDIA:"../secret.txt"',
        { text: "", rejectedMediaCount: 1 },
      ],
      [
        'MEDIA:"/tmp/strip.png" `../secret.txt` `second.png`',
        "/tmp/strip.png",
        undefined,
        { text: "", mediaUrls: ["second.png"], rejectedMediaCount: 1 },
      ],
      [
        'MEDIA:"/tmp/strip.png" `a" b\' c.png` `d.png`',
        "/tmp/strip.png",
        undefined,
        { text: "", mediaUrls: [`a" b' c.png`, "d.png"] },
      ],
      [
        'MEDIA:"/tmp/strip.png" `/tmp/a /b.png`',
        "/tmp/strip.png",
        undefined,
        { text: "", mediaUrls: ["/tmp/a /b.png"] },
      ],
      [
        'MEDIA:"/tmp/strip.png" `note about /tmp/x.png`',
        "/tmp/strip.png",
        undefined,
        { text: "", mediaUrls: ["note about /tmp/x.png"] },
      ],
      [
        'MEDIA:"/tmp/strip.png" `/tmp/a" /b\' c.png`',
        "/tmp/strip.png",
        undefined,
        { text: "", mediaUrls: [`/tmp/a" /b' c.png`] },
      ],
      [
        'MEDIA:"/tmp/strip.png" ` /tmp/a.png `',
        "/tmp/strip.png",
        undefined,
        { text: "", mediaUrls: ["/tmp/a.png"] },
      ],
      [
        "MEDIA:`/tmp/keep.png,` `/tmp/strip.png`",
        "/tmp/strip.png",
        "MEDIA:`/tmp/keep.png,`",
        { text: "", mediaUrls: ["/tmp/keep.png"] },
      ],
      [
        "MEDIA:`https://example.com/keep.png,` `https://example.com/strip.png`",
        "https://example.com/strip.png",
        "MEDIA:`https://example.com/keep.png,`",
        { text: "", mediaUrls: ["https://example.com/keep.png"] },
      ],
      [
        "MEDIA:`(https://example.com/keep.png)` `https://example.com/strip.png`",
        "https://example.com/strip.png",
        "MEDIA:`(https://example.com/keep.png)`",
        { text: "", mediaUrls: ["https://example.com/keep.png"] },
      ],
      [
        "MEDIA:`/tmp/keep.png` `/tmp/strip.png`",
        "/tmp/strip.png",
        "MEDIA:`/tmp/keep.png`",
        { text: "", mediaUrls: ["/tmp/keep.png"] },
      ],
      [
        "MEDIA:`/tmp/chart.png /tmp/other.png`",
        "/tmp/chart.png",
        "MEDIA:`/tmp/other.png`",
        { text: "", mediaUrls: ["/tmp/other.png"] },
      ],
      [
        "MEDIA:`/tmp/chart.png /tmp/other.png`",
        "/tmp/other.png",
        "MEDIA:`/tmp/chart.png`",
        { text: "", mediaUrls: ["/tmp/chart.png"] },
      ],
      [
        "MEDIA:`/tmp/a.png /tmp/b.png` `/tmp/c.png`",
        "/tmp/c.png",
        "MEDIA:`/tmp/a.png /tmp/b.png`",
        { text: "", mediaUrls: ["/tmp/a.png", "/tmp/b.png"] },
      ],
      [
        "MEDIA:/tmp/keep.png https://example.com/strip.png caption",
        "https://example.com/strip.png",
        undefined,
        { text: "caption", mediaUrls: ["/tmp/keep.png"] },
      ],
    ];

    for (const [input, stripUrl, expectedText, reparsed] of exactCases) {
      const result = stripMatchingMediaDirectives(input, (url) => url === stripUrl);
      expect(result.stripped).toBe(true);
      if (expectedText !== undefined) {
        expect(result.text).toBe(expectedText);
      }
      expect(splitMediaFromOutput(result.text, { extractAudioDirectives: false })).toMatchObject(
        reparsed,
      );
    }
  });

  it("keeps fenced code blocks, CRLF separators, and standalone blank boundaries intact", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        'Intro\r\n\r\n```txt\r\nMEDIA:/tmp/chart.png\r\n```\r\nMEDIA:/tmp/chart.png\r\nMEDIA:"/tmp/keep.png?sig=1,"',
        'Intro\r\n\r\n```txt\r\nMEDIA:/tmp/chart.png\r\n```\r\nMEDIA:"/tmp/keep.png?sig=1,"',
      ],
      ["Final C\n\nMEDIA:/tmp/chart.png", "Final C"],
      ["Final C\n\nMEDIA:/tmp/chart.png\n", "Final C"],
      ["MEDIA:/tmp/chart.png\n\nFinal C", "Final C"],
      ["\nMEDIA:/tmp/chart.png\n\nFinal C", "Final C"],
      ["MEDIA:/tmp/chart.png", ""],
      ["\nMEDIA:/tmp/chart.png\n", ""],
      ["Intro\r\nMEDIA:/tmp/chart.png\r\nOutro\r\n", "Intro\r\nOutro\r\n"],
      ["Intro\n\nMEDIA:/tmp/chart.png\n\nOutro", "Intro\n\nOutro"],
      ["Intro\n\n\nOutro\nMEDIA:/tmp/chart.png", "Intro\n\n\nOutro"],
    ];

    for (const [input, expected] of cases) {
      expect(stripMatchingMediaDirectives(input, (url) => url === "/tmp/chart.png")).toEqual({
        text: expected,
        stripped: true,
      });
    }
  });
});
