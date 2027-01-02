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
const plainTheme = { ...coloredTheme, code: (text: string) => text };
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

function linkedText(links: string[]) {
  const texts = new Map<string, string>();
  for (const part of links) {
    const [text = "", target = ""] = part.slice(1, -1).split("](");
    texts.set(target, (texts.get(target) ?? "") + text);
  }
  return [...texts];
}

function renderLinks(text: string, width: number, hyperlinks: boolean, theme = coloredTheme) {
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, hyperlinks });
  try {
    const lines = new HyperlinkMarkdown(text, 0, 0, theme).render(width);
    const unlinked = new Markdown(text, 0, 0, theme).render(width);
    expect(lines.map(stripAnsi)).toEqual(unlinked.map(stripAnsi));
    return osc8Links(lines);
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
  const phrase = 'https://example.test/search?q="exact+phrase"&page=2';
  const ticks = "https://example.test/search?q=`code`";
  const template = "https://{{host}}/users/{id}/posts?filter[name]=x";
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
    ["escaped quotes", 120, fence(`"{\\"url\\":\\"${query}\\"}"`), [link(query)]],
    ["an odd escaped quote", 120, fence(`{"a":"5\\"","b":"See ${item}","c":"d"}`), [link(item)]],
    [
      "quotes in a quotation",
      120,
      fence(`sh -c 'open '${cube}''\nsh -c "curl "${item}""`),
      [link(cube), link(item)],
    ],
    ["a quoted value in a quotation", 120, fence(`curl '${filter}'`), [link(filter)]],
    ["an apostrophe before a quotation", 120, fence(`# Don't run 'curl ${item}'`), [link(item)]],
    ["a letter before the quote", 120, fence(`SELECT N'${item}'`), [link(item)]],
    ["an apostrophe in quotes", 120, `Run \`open '${cube}'\`.`, [link(cube)]],
    ["quotes in the address", 120, fence(`# Don't open ${filter}`), [link(filter)]],
    ["a last apostrophe", 120, `Open \`${song}\`.`, [link(song)]],
    ["one after quoted words", 120, fence(`open -a 'Web' ${song}`), [link(song)]],
    ["quotes over two lines", 120, fence(`ssh host 'cd /srv\ncurl ${item}'`), [link(item)]],
    ["an odd quote before", 120, fence(`quote = "'"\nurl = '${item}'`), [link(item)]],
    ["a word joiner after it", 120, `\`${list}\`\u2060 next`, [link(list)]],
    [
      "Markdown source",
      120,
      `Write \`[Inc.](${inc})\` or \`[Inc.](${inc} "Company")\`.`,
      [link(inc), link(inc)],
    ],
    ["a quoted phrase in the address", 120, `Open \`${phrase}\`.`, [link(phrase)]],
    ["backticks in the address", 120, fence(`Open ${ticks} now.`), [link(ticks)]],
    ["backticks around a command", 120, fence(`BODY=\`curl ${item}\``), [link(item)]],
    ["placeholders in the address", 120, fence(`curl ${template}`), [link(template)]],
    ["braces around the address", 120, fence(`\\href{${item}}{Docs}`), [link(item)]],
    [
      "brackets around the address",
      120,
      fence(`links: [${list}, ${item}]`),
      [link(list), link(item)],
    ],
    ["an f-string", 120, fence(`print(f'Open ${item}')`), [link(item)]],
    ["a footnote after the address", 120, fence(`${list}[1] or ${item}`), [link(list), link(item)]],
    ["a quoted column after the address", 120, fence(`docs,${item},"b"`), [link(item)]],
    ["an escaped ampersand", 120, fence(`curl ${list}?x=1\\&y=2 -O`), [link(`${list}?x=1\\&y=2`)]],
    ["an escape after the address", 120, fence(`printf "${item}\\n"`), [link(item)]],
    ["an escape in inline code", 120, `\`printf '${item}\\n'\`/c`, [link(item)]],
    ["quoted neighbors", 120, `\`['${list}',f'${item}']\``, [link(list), link(item)]],
    ["a letter before double quotes", 120, fence(`x"${item}"y`), [link(item)]],
    [
      "an escaped quote before it",
      120,
      fence(`echo "5\\"" ${list}?q=5"x`),
      [link(`${list}?q=5"x`)],
    ],
    ["an open quotation", 120, fence(`echo "${list}\\n${item}`), [link(list), link(item)]],
    [
      "a quote that closes nothing",
      120,
      fence(`See ${list}" or ${item}", then`),
      [link(list), link(item)],
    ],
    ["an odd double quote in it", 120, fence(`open ${list}?q=5"x7 now`), [link(`${list}?q=5"x7`)]],
    ["an odd backtick in it", 120, fence(`open ${list}?q=5\`x7 now`), [link(`${list}?q=5\`x7`)]],
    ["quotes at its end", 120, fence(`open ${list}?q="x" now`), [link(`${list}?q="x"`)]],
    ["a quote at the end of a line", 120, fence(`${list}?q=5"`), [link(`${list}?q=5"`)]],
    [
      "odd braces in it",
      120,
      fence(`open ${list}?q=}x\nopen ${list}?q={x`),
      [link(`${list}?q=}x`), link(`${list}?q={x`)],
    ],
    ["a closing brace after the address", 120, fence(`a{background:${item}}b{x:y}`), [link(item)]],
    ["a backslash in it", 120, fence(`open ${list}\\b now`), [link(`${list}\\b`)]],
    ["a less-than sign in it", 120, fence(`open ${list}?x<5 now`), [link(`${list}?x<5`)]],
    ["tags after the address", 120, fence(`${list}<br>${item}</p>`), [link(list), link(item)]],
    [
      "the header of a code block",
      22,
      fence("echo hi").replace("\n", `text ${item}\n`),
      [link(item, list), link(item, "/b")],
    ],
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
    ["`https://example.test/users/`{id}/posts", "https://example.test/users/{id}/posts"],
    ["`https://example.test/users/{`id}/posts", "https://example.test/users/{id}/posts"],
    ["`https://example.test/users/`{{id}}/posts", "https://example.test/users/{{id}}/posts"],
    ["`https://example.test/users/{{id`}}/posts", "https://example.test/users/{{id}}/posts"],
    ["`https://example.test/users/{{id}`}/posts", "https://example.test/users/{{id}}/posts"],
    ['`https://example.test/a?q=`"b"&page=2', 'https://example.test/a?q="b"&page=2'],
    ['`https://example.test/a?q="b`"&page=2', 'https://example.test/a?q="b"&page=2'],
    [`\`${filter.slice(0, -2)}\`')`, filter],
    ["`https://example.test/a?q=1`|2", "https://example.test/a?q=1|2"],
    ["`see https://example.test/a?`page=2", "https://example.test/a?page=2"],
    ["`https://example.test/`caf\u00e9", "https://example.test/caf\u00e9"],
    ["`https://example.test/wiki/`\u5317\u4eac", "https://example.test/wiki/\u5317\u4eac"],
    [
      "`https://example.test/guide`\u5317\u4eac/index.html",
      "https://example.test/guide\u5317\u4eac/index.html",
    ],
    [
      "`https://example.test/guide`\u5317\u4eac/\u6307\u5357",
      "https://example.test/guide\u5317\u4eac/\u6307\u5357",
    ],
    ["`https://example.test/`\u7b2c2\u7ae0/1.5/a", "https://example.test/\u7b2c2\u7ae0/1.5/a"],
    [
      "`https://example.test/v1`\u7248\u672c2.0/\u4e0b\u8f7d",
      "https://example.test/v1\u7248\u672c2.0/\u4e0b\u8f7d",
    ],
    ["`https://example.test/guide`\u5317%20\u4eac", "https://example.test/guide\u5317%20\u4eac"],
    ["`https://example.test/`\u2764\ufe0f/a", "https://example.test/\u2764\ufe0f/a"],
    ["`https://example.test/Rubik`'s_Cube", "https://example.test/Rubik's_Cube"],
    ["`https://`example.test/docs", "https://example.test/docs"],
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
    ["curly possessive", `\`${list}/\`\u2019s page`, [link(`${list}/`)]],
    ["punctuation", `(\`${list}\`), \`${list}\`.`, [link(list), link(list)]],
    ["other punctuation", `\`${list}\`/docs\u3002`, [link(`${list}/docs`)]],
    [
      "a period that another address ends with",
      `Read \`${list}\`/docs. [Other](${list}/docs.)`,
      [link(`${list}/docs`), link(`${list}/docs.`, "Other")],
    ],
    ["other scripts", `\`${list}\`を参照`, [link(list)]],
    ["a date after other scripts", `\`${list}\`は12/25に公開`, [link(list)]],
    ["a percentage after other scripts", `\`${list}\`は10%です`, [link(list)]],
    ["literal asterisks and other scripts", `**\`${list}\`**и`, [link(list)]],
    ["a word before a link", `\`${list}\`and[1](${path})`, [link(list), link(path, "1")]],
    [
      "a word in another script before a link",
      `\`${list}/\`或[1](${path})`,
      [link(`${list}/`), link(path, "1")],
    ],
    ["a link", `\`${list}\`[1](${path})`, [link(list), link(path, "1")]],
  ])("keeps text after inline code out of the address: %s", (_name, text, links) => {
    expect(renderLinks(text, 120, true)).toEqual(links);
  });

  it("keeps a label out of an address that ends inside the code before it", () => {
    const text = `\`See ${list}. Then\` [Other](${path})`;
    expect(renderLinks(text, 120, false, plainTheme)).toEqual([link(list), link(path)]);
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
    ["after a path", `\`${list}\`/docs[1](${path})`, 120, [link(`${list}/docs`), link(path)]],
    ["after a file", `\`${list}/\`b[1](${path})`, 120, [link(item), link(path)]],
    [
      "after a path and a parenthesis",
      `\`${list}\`/docs([1](${path}))`,
      120,
      [link(`${list}/docs`), link(path)],
    ],
    ["after a port", `\`${list}\`:80 or ${path}`, 120, [link(`${list}:80`), link(path)]],
    [
      "after a port and a comma",
      `\`${list}\`:80,[1](${path})`,
      120,
      [link(`${list}:80`), link(path)],
    ],
    ["before a word in code", "**https://example.test/**`a`", 120, [link(list)]],
    ["below a block", `${fence(`"${item}"`)}\n${path}`, 120, [link(item), link(path)]],
  ])("links a plain address next to code: %s", (_name, text, width, links) => {
    expect(renderLinks(text, width, false)).toEqual(links);
  });

  it.each([
    ["an HTML block", `<div>\n${ticks}\n</div>\n\n\`\`${ticks}&page=2\`\``],
    ["a list", `- ${ticks}\n- \`\`${ticks}&page=2\`\``],
    ["a quote", `> ${ticks}\n>\n> ${fence(`${ticks}&page=2`).replaceAll("\n", "\n> ")}`],
    ["a table", `|A|B|\n|---|---|\n|${ticks}|\`\`${ticks}&page=2\`\`|`],
  ])("links a wrapped address next to a longer one in code: %s", (_name, text) => {
    for (const hyperlinks of [true, false]) {
      const targets = renderLinks(text, 30, hyperlinks).map((row) => row.split("](")[1]);
      expect(new Set(targets)).toEqual(new Set([`${ticks})`, `${ticks}&page=2)`]));
    }
  });

  it.each([
    [true, 120, [link(item, `See ${list}`)]],
    [false, 120, [link(list), link(item)]],
    [false, list.length, [link(list), link(item, "https://example.test/"), link(item, "a/b")]],
  ])("links code in a label: native hyperlinks=%s at %s columns", (hyperlinks, width, links) => {
    expect(renderLinks(`[See \`${list}\`](${item})`, width, hyperlinks)).toEqual(links);
  });

  it.each([
    ["Chinese text after it", list, "\u5317", list],
    ["Chinese text at its end", `${list}\u5317`, " \u4eac\u4eac x", `${list}\u5317`],
    ["an emoji at its end", `${list}\u{1f44d}`, " \u4eac\u4eac x", `${list}\u{1f44d}`],
  ])("keeps the rows of a narrow table with an address in code: %s", (_name, code, after, url) => {
    const text = `|A|B|\n|---|---|\n|\`${code}\`${after}|x|`;
    for (const width of [9, 10, 11, 12, 20]) {
      for (const hyperlinks of [true, false]) {
        const links = renderLinks(text, width, hyperlinks, plainTheme);
        expect(linkedText(links)).toEqual([[url, url]]);
      }
    }
  });

  it("links every address in a table with too many columns for the terminal", () => {
    const cells = [`\`${item}\``, `\`curl "${list}"\``, `${list}/c`, `[Docs](${path})`, "x"];
    const text = `| A | B | C | D | E |\n|---|---|---|---|---|\n| ${cells.join(" | ")} |`;
    for (const hyperlinks of [true, false]) {
      const links = renderLinks(text, 20, hyperlinks);
      expect(linkedText(links)).toEqual([item, list, `${list}/c`, path].map((url) => [url, url]));
    }
  });

  it("links emoji that need two terminal columns", () => {
    const url = `${list}/\u2764\ufe0f/1\ufe0f\u20e3`;
    const ending = `${list}?q=\u2764\ufe0f\u2764\ufe0f`;
    expect(renderLinks(`\`${url}\` or \`${ending}\`.`, 120, true)).toEqual([
      link(url),
      link(ending),
    ]);
    expect(renderLinks(`Open \`${url}\` now`, 30, true)).toEqual([link(url)]);
  });

  it("links two addresses in code without a space between them", () => {
    expect(renderLinks(`\`${list}\`**\`${item}\`**`, 120, true)).toEqual([link(list), link(item)]);
  });

  it.each([
    ["a combining mark after inline code", `\`${list}/\u0915\`\u0903/b`, `${list}/\u0915\u0903/b`],
    ["three spacing marks", `\`${list}/\`\u0903\u0903\u0903/b`, `${list}/\u0903\u0903\u0903/b`],
    ["a number sign", `\`${list}/\u{110bd}1/b\``, `${list}/\u{110bd}1/b`],
  ])("links all characters of an address: %s", (_name, text, url) => {
    for (const width of [17, 21, 22, 23, 24, 120]) {
      expect(linkedText(renderLinks(text, width, true))).toEqual([[url, url]]);
    }
  });

  it.each([
    ["a flag that ends after the code", `${list}/\u{1f1e6}`, "\u{1f1f9}", true],
    [
      "a second flag that ends after the code",
      `${list}/\u{1f1e6}\u{1f1f9}\u{1f1e6}`,
      "\u{1f1f9}",
      true,
    ],
    ["a digit whose keycap is after the code", `${list}/1`, "\ufe0f\u20e3", true],
    ["a letter that joins the next space", `${list}/\u0d4e`, "", true],
    ["such a letter after the code", list, "\u0d4e", false],
  ])("links every address exactly: %s", (_name, code, after, joined) => {
    const url = joined ? code + after : code;
    for (const [text, urls] of [
      [`\`${code}\`${after} and \`curl "${item}"\``, [url, item]],
      [`\`curl "${item}"\` and \`${code}\`${after}`, [item, url]],
    ] as const) {
      for (const theme of [coloredTheme, plainTheme]) {
        for (const hyperlinks of [true, false]) {
          const links = renderLinks(text, 120, hyperlinks, theme);
          expect(links).toEqual(urls.map((target) => link(target)));
        }
        for (const width of [20, 21, 22, 23, 24, 25, 40]) {
          const links = renderLinks(text, width, true, theme);
          expect(linkedText(links)).toEqual(urls.map((target) => [target, target]));
        }
      }
    }
  });

  it("keeps the rows of a table when an address ends in a letter that joins the next space", () => {
    const url = `${list}/\u0d4e`;
    const text = `|A|B|\n|---|---|\n|\`${url}\`|x|\n|\`${item}\`|y|`;
    for (const theme of [coloredTheme, plainTheme]) {
      expect(renderLinks(text, 40, true, theme)).toEqual([link(url), link(item)]);
    }
  });

  it("links every address exactly when an emoji continues after the code", () => {
    const url = `${list}/\u{1f469}`;
    const text = `\`${url}\`\u200d\u{1f469} and \`curl "${item}"\``;
    for (const theme of [coloredTheme, plainTheme]) {
      const links = renderLinks(text, 120, true, theme);
      expect(links).toEqual([link(url, `${url}\u200d\u{1f469}`), link(item)]);
    }
  });

  const hearts = "\u2764\ufe0f".repeat(6);
  const heartUrl = `${list}/${hearts}`;
  it.each([
    ["in a paragraph", `\`${item}\` \`${heartUrl}\` ${hearts} x`, [item, heartUrl]],
    ["in a code block", fence(`${item} ${heartUrl}b ${hearts} x`), [item, `${heartUrl}b`]],
    ["in a table", `|A|\n|---|\n|\`${heartUrl}\`|\n\n${hearts} x`, [heartUrl]],
    ["in a quote", `> \`${heartUrl}\` ${hearts}\n\n${hearts}`, [heartUrl]],
    ["in a quoted list", `> - \`${item}\` ${hearts}\n> - \`${heartUrl}\``, [item, heartUrl]],
    ["in a quoted block", `> ${fence(heartUrl).replaceAll("\n", "\n> ")}`, [heartUrl]],
  ])("links emoji of an address that wrap onto their own rows: %s", (_name, text, urls) => {
    for (const hyperlinks of [true, false]) {
      const links = renderLinks(text, 8, hyperlinks);
      expect(linkedText(links)).toEqual(urls.map((url) => [url, url]));
    }
  });

  it("links every address in a long code block", () => {
    const urls = Array.from({ length: 1300 }, (_value, index) => `${list}/${index}`);
    expect(renderLinks(fence(urls.join("\n")), 120, true)).toEqual(urls.map((url) => link(url)));
  });

  const selectors = Array.from({ length: 240 }, (_value, index) =>
    String.fromCodePoint(0xe0100 + index),
  );
  it.each([
    ["one that no mark uses", "\u{e01ef}"],
    ["the first mark", "\u{e0124}"],
    ["a whole mark", "\u{e0124}\u{e0100}\u{e0124}"],
    ["all but one", selectors.slice(0, -1).join("")],
  ])("keeps variation selectors in the reply: %s", (_name, selector) => {
    const url = `${list}/\u845b${selector}`;
    const text = `\u845b${selector} \`${url}\` \u845b${selector}\n\n${fence(`"${url}"`)}`;
    for (const hyperlinks of [true, false]) {
      expect(renderLinks(text, 120, hyperlinks)).toEqual([link(url), link(url)]);
      expect(linkedText(renderLinks(text, 20, hyperlinks))).toEqual([[url, `${url}${url}`]]);
    }
  });

  it("still links an address when the reply contains every variation selector", () => {
    const text = `\u845b${selectors.join("")}\n\n${fence(item)}`;
    for (const hyperlinks of [true, false]) {
      expect(renderLinks(text, 120, hyperlinks)).toEqual([link(item)]);
    }
  });

  it("renders code with thousands of nested quotes", () => {
    expect(renderLinks(fence(",'{a".repeat(10_000)), 120, true)).toEqual([]);
  });

  it("links a wrapped address after the text changed from a longer one", () => {
    const markdown = new HyperlinkMarkdown(`${item}/archive`, 0, 0, markdownTheme);
    markdown.render(list.length);
    markdown.setText(item);

    expect(osc8Links(markdown.render(list.length))).toEqual([link(item, list), link(item, "/b")]);

    markdown.setText(`\u845b\u{e0124} \`${item}\``);
    const lines = markdown.render(120);
    expect(osc8Links(lines)).toEqual([link(item)]);
    expect(lines.map((line) => stripAnsi(line).trimEnd())).toEqual([`\u845b\u{e0124} ${item}`]);
  });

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
