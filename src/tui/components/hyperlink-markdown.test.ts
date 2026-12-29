import { getCapabilities, Markdown, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { iterateAnsiSegments } from "../../../packages/terminal-core/src/ansi-sequences.js";
import { stripAnsi } from "../../../packages/terminal-core/src/ansi.js";
import { normalizeTestText } from "../../../test/helpers/normalize-text.js";
import { markdownTheme } from "../theme/theme.js";
import { HyperlinkMarkdown } from "./hyperlink-markdown.js";

const coloredTheme = {
  ...markdownTheme,
  code: (text: string) => `\x1b[33m${text}\x1b[39m`,
  highlightCode: undefined,
};
const link = (target: string, text = target) => `[${text}](${target})`;

function osc8Links(lines: string[]) {
  const links: string[] = [];
  let target = "";
  let text = "";
  for (const segment of iterateAnsiSegments(lines.join("\n"))) {
    if (segment.kind !== "ansi") {
      text += segment.value;
    } else if (segment.value.startsWith("\x1b]8;;")) {
      if (target && text) {
        links.push(link(target, text));
      }
      target = segment.value.slice("\x1b]8;;".length, segment.value.endsWith("\x1b\\") ? -2 : -1);
      text = "";
    }
  }
  return links;
}

function renderLinks(text: string, width: number, hyperlinks: boolean) {
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, hyperlinks });
  try {
    return osc8Links(new HyperlinkMarkdown(text, 0, 0, coloredTheme).render(width));
  } finally {
    setCapabilities(capabilities);
  }
}

describe("HyperlinkMarkdown", () => {
  it("wraps long addresses without inserting spaces into their text", () => {
    const text = "alexandertheodorewilliamson@example.org";
    const constructed = new HyperlinkMarkdown(text, 0, 0, markdownTheme);
    const updated = new HyperlinkMarkdown("previous text", 0, 0, markdownTheme);
    updated.setText(text);

    for (const width of [120, 16]) {
      for (const markdown of [constructed, updated]) {
        const lines = markdown.render(width);
        expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
        expect(lines.map((line) => stripAnsi(line).trimEnd()).join("")).toBe(text);
      }
    }
  });

  it("links the complete parenthetical URL rendered by pi-tui", () => {
    const url = "https://en.wikipedia.org/wiki/URL_(disambiguation)";
    const markdown = new HyperlinkMarkdown(`[Wikipedia](${url})`, 0, 0, markdownTheme);

    const rendered = markdown.render(120).join("\n");

    expect(rendered).toContain(`\x1b]8;;${url}`);
    expect(normalizeTestText(rendered)).toContain("Wikipedia");
  });

  const list = "https://example.test/a";
  const item = "https://example.test/a/b";
  const path = "https://example.test/path";
  const cube = "https://en.wikipedia.org/wiki/Rubik's_Cube";
  const song = "https://en.wikipedia.org/wiki/Truckin'";
  const filter = "https://example.test/users?$filter=startswith(name,'A')";
  const query = "https://example.test/search?q=why?";
  const inc = "https://en.wikipedia.org/wiki/Inc.";
  const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

  it.each([
    [
      "inline code",
      120,
      `Run \`curl ${item}\` or \`curl ${path} -o out\`.`,
      [link(item), link(path)],
    ],
    ["double quotes", 120, `Run \`curl "${item}" -o out\`.`, [link(item)]],
    ["single quotes", 120, fence(`sh -c 'curl ${item}'`), [link(item)]],
    ["a quoted argument", 120, fence(`curl -H'Origin: ${path}'`), [link(path)]],
    ["a quoted query", 120, `Run \`curl "${query}"\` or \`${query}\`.`, [link(query), link(query)]],
    ["a sentence", 120, `\`echo 'Is it ${item}?'\``, [link(item)]],
    ["escaped quotes", 120, fence(`"{\\"url\\":\\"${item}\\"}"`), [link(item)]],
    ["an apostrophe in quotes", 120, `Run \`open '${cube}'\`.`, [link(cube)]],
    ["quotes in the address", 120, fence(`# Don't open ${filter}`), [link(filter)]],
    ["a last apostrophe", 120, `Open \`${song}\`.`, [link(song)]],
    ["one after quoted words", 120, fence(`open -a 'Web' ${song}`), [link(song)]],
    ["quotes over two lines", 120, fence(`ssh host 'cd /srv\ncurl ${item}'`), [link(item)]],
    ["an odd quote before", 120, fence(`quote = "'"\nurl = '${item}'`), [link(item)]],
    ["a word joiner after it", 120, `\`${list}\`\u2060 next`, [link(list)]],
    ["Markdown source", 120, `Write \`[Inc.](${inc})\`.`, [link(inc)]],
    ["quoted neighbors", 120, `\`['${list}',f'${item}']\``, [link(list), link(item)]],
    ["one that extends another", 120, `\`${list}\` or \`${item}\``, [link(list), link(item)]],
    [
      "one that continues elsewhere",
      120,
      `\`"${list}"\` or \`${list}\` or \`${list}\`/b`,
      [link(list), link(list), link(item)],
    ],
    ["a compact table", 120, `|A|B|\n|---|---|\n|\`${list}\`/b|yes|`, [link(item)]],
    ["alternatives", 120, `\`${item}\`/\`${list}\``, [link(item), link(list)]],
    ["a port outside the quotes", 120, `\`"${list}"\`:3000`, [link(list)]],
    ["separate lines", 120, `\`${path}\`\n${fence('https://\nexample.test/path"x')}`, [link(path)]],
    [
      "a wrap where a shorter one ends",
      22,
      `\`${list}\`\n${fence(item)}`,
      [link(list), link(item, list), link(item, "/b")],
    ],
    [
      "a wrap after the scheme",
      29,
      `\`--documentation-url="${path}"\``,
      [link(path, "https://"), link(path, "example.test/path")],
    ],
    ["a wrap before the next word", 29, fence(`curl ${list} -o out`), [link(list)]],
    ["a wrap before a full row", 22, `\`${list}\` abcdefghijklmnopqrstuv`, [link(list)]],
    [
      "a wrap in a table",
      24,
      `| Address | Use |\n|---|---|\n| \`"${item}"\` | yes |`,
      [link(item, "https://exampl"), link(item, "e.test/a/b")],
    ],
    [
      "a wrap in a quote",
      20,
      `> Use \`"${item}"\`.`,
      [link(item, "https://example.t"), link(item, "est/a/b")],
    ],
  ])("links the exact address in code: %s", (_name, width, text, links) => {
    const lines = new HyperlinkMarkdown(text, 0, 0, markdownTheme).render(width);
    const unlinked = new Markdown(text, 0, 0, markdownTheme).render(width);

    expect(osc8Links(lines)).toEqual(links);
    expect(lines.map(stripAnsi)).toEqual(unlinked.map(stripAnsi));
  });

  it.each([
    ["`http://localhost`:3000", "http://localhost:3000"],
    ["``http://localhost``:3000", "http://localhost:3000"],
    ["**`http://[::1]`**:3000/docs", "http://[::1]:3000/docs"],
    ["`https://example.test/`docs", "https://example.test/docs"],
    ["`https://example.test/a`?page=2", "https://example.test/a?page=2"],
    ["`https://example.test/a`;format=json", "https://example.test/a;format=json"],
  ])("links the whole address that continues after inline code: %s", (text, url) => {
    const markdown = new HyperlinkMarkdown(`Open ${text} now.`, 0, 0, markdownTheme);

    expect(osc8Links(markdown.render(120))).toEqual([link(url)]);
    for (const width of [url.length - 1, 10]) {
      const wrapped = osc8Links(markdown.render(width));
      expect(wrapped.length).toBeGreaterThan(1);
      expect(wrapped.every((part) => part.endsWith(`](${url})`))).toBe(true);
    }
  });

  const table = "|A|B|\n|---|---|\n|%s|x|";
  it.each([
    ["where the code ends", 22, "%s", list, "/docs"],
    ["after the code", 24, "%s", `${list}/d`, "ocs"],
    ["where the code ends in a table", 30, table, list, "/docs"],
    ["after the code in a table", 32, table, `${list}/d`, "ocs"],
  ])(
    "links both rows of it next to a longer address: a wrap %s",
    (_name, width, place, ...rows) => {
      const url = `${list}/docs`;
      const text = `${place.replace("%s", `\`${list}\`/docs`)}\n\n${url}/archive`;
      for (const hyperlinks of [true, false]) {
        const links = renderLinks(text, width, hyperlinks);
        expect(links.slice(0, 2)).toEqual(rows.map((row) => link(url, row)));
      }
    },
  );

  it.each([
    ["possessive", `\`${list}\`'s page`, [link(list)]],
    ["punctuation", `(\`${list}\`), \`${list}\`.`, [link(list), link(list)]],
    ["other scripts", `\`${list}\`を参照`, [link(list)]],
    ["a link", `\`${list}\`[1](${path})`, [link(list), link(path, "1")]],
  ])("keeps text after inline code out of the address: %s", (_name, text, links) => {
    expect(renderLinks(text, 120, true)).toEqual(links);
  });

  it.each([
    [
      "the same address",
      `\`${item}\` ${item}`,
      23,
      [
        link(item, "https://example.test/a/"),
        link(item, "b"),
        link(item, "https://example.test/a/"),
        link(item, "b"),
      ],
    ],
    [
      "a shorter address",
      `\`${list}\` ${item}`,
      22,
      [link(list), link(item, list), link(item, "/b")],
    ],
    [
      "on the same row",
      `${item} \`http://localhost\``,
      23,
      [link(item, "https://example.test/a/"), link(item, "b"), link("http://localhost")],
    ],
    ["after a slash", `\`${list}\`/${path}`, 120, [link(list), link(path)]],
    ["after a label", `\`${list}\`/[1](${path})`, 120, [link(list), link(path)]],
    ["after a port", `\`${list}\`:80 or ${path}`, 120, [link(`${list}:80`), link(path)]],
    ["below a block", `${fence(`"${item}"`)}\n${path}`, 120, [link(item), link(path)]],
  ])("links a plain address next to code: %s", (_name, text, width, links) => {
    expect(renderLinks(text, width, false)).toEqual(links);
  });

  it.each([
    [true, [link(item, `See ${list}`)]],
    [false, [link(item, list), link(item)]],
  ])(
    "keeps the authored target of code in a label with native hyperlinks=%s",
    (hyperlinks, links) => {
      expect(renderLinks(`[See \`${list}\`](${item})`, 120, hyperlinks)).toEqual(links);
    },
  );

  it("sanitizes constructor and updated markdown before rendering", () => {
    const attack = "\x1b]52;c;Y2xpcGJvYXJk\x07";
    const url = "https://example.test/path?mode=copy-safe#proof";
    const markdown = new HyperlinkMarkdown(`before${attack}after`, 0, 0, markdownTheme);

    expect(markdown.render(80).join("\n")).toContain("beforeafter");
    expect(markdown.render(80).join("\n")).not.toContain(attack);

    markdown.setText(`next\u009b31munsafe\u009b0m ${url}${attack}`);
    const updated = markdown.render(120).join("\n");
    expect(updated).toContain("nextunsafe");
    expect(updated).not.toContain("\u009b");
    expect(updated).toContain(`\x1b]8;;${url}`);
    expect(normalizeTestText(updated)).toContain(url);
    expect(updated).not.toContain("Y2xpcGJvYXJk");
  });

  it("renders a neutral fallback when nonempty markdown sanitizes to empty", () => {
    const markdown = new HyperlinkMarkdown("\x1b]0;title\x07", 0, 0, markdownTheme);

    expect(markdown.render(80).map(normalizeTestText).join("\n")).toContain("(no output)");

    markdown.setText("");
    expect(markdown.render(80).map(normalizeTestText).join("\n")).not.toContain("(no output)");
  });

  it("keeps horizontal padding outside isolates while OSC8 targets wrap intact", () => {
    const url = "https://example.test/rtl-proof/with/a/long/path";
    const lines = new HyperlinkMarkdown(`مرحبا ${url}`, 2, 0, markdownTheme).render(24);
    const rtlLine = lines.find((line) => line.includes("مرحبا"));
    const links = osc8Links(lines);

    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((line) => visibleWidth(line) === 24)).toBe(true);
    expect(rtlLine?.startsWith("  \u2067")).toBe(true);
    expect(rtlLine?.trimEnd().endsWith("\u2069")).toBe(true);
    expect(rtlLine?.endsWith("  ")).toBe(true);
    expect(links.length).toBeGreaterThan(1);
    expect(links.every((wrapped) => wrapped.endsWith(`](${url})`))).toBe(true);
  });
});
