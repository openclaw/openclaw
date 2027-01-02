import { expect, it } from "vitest";
import { hasSkillOutsideWebAddresses } from "./skill-reference-token.ts";

it("classifies skills immediately and agrees with the loaded Markdown URL spans", async () => {
  const issue = "https://github.com/openclaw/openclaw/issues/123，";
  const adjacent = [
    "https://example.org",
    "[a](https://example.org)",
    "[a](<https://example.org/a b>)",
  ];
  const separate = [
    "(https://example.org)",
    "'https://example.org'",
    "'http://example.org:8080'",
    "'https://[::1]'",
    "https://example.org,",
    "Use https:///",
    "Use http://?q=",
    "Use https://#",
    "Use prefixhttps://example.org/",
    "Use _https://example.org/",
    "Use https://example.org/path(",
    "Use https://example.org/path[",
    "Use https://example.org/path{",
    "Use https://example.org/path((nested)",
    "https://example.org’",
    "(https://example.org/a(b))",
    "[https://example.org/a]",
    "{https://example.org/a}",
    "https://example.org/\u00a0",
    "Review <https://example.org/guide ",
    "[docs](https://example.org/guide)",
    "[docs](https://example.org/a(b))",
    "https://example.org/ use (",
    "[docs](<https://example.org/a b>) ",
    issue,
    `See docs](${issue}`,
    `[notes]\n\nSee docs](${issue}`,
    `[notes] See docs](${issue}`,
    "`[label]` See docs](" + issue,
    "See `[` docs](" + issue,
    '"https://example.org/"',
  ].map((prefix) => `${prefix}$cla`);
  separate.push("[docs](guide-$cla) https://example.org");
  for (const outer of ["www.example.org", "ftp://example.org", "//example.org"]) {
    separate.push(`${outer}/redirect?next=(https://example.net/?q=$cla)`);
  }
  const literal = [
    "https://example.org/a(b)$cla",
    "Use https://example.org/path($cla)",
    "Use https://example.org/path(https://example.net/$cla",
    "Use https://example.org/path(aoo[$cla)",
    "Use 〈https://example.org/$cla",
    "'https://example.org/path'$cla",
    "https://example.org/?q='$cla'",
    "https://example.org/#'$cla'",
    "[docs](https://example.org'$cla)",
    "https://example.org/a[b]$cla",
    "https://example.org/a{b}$cla",
    "https://example.org/a[b)]$cla",
    "[docs](<https://example.org/a\u00a0$cla>)",
    "[docs](<https://example.org/a $cla>)",
    "[docs](<https://example.org/a\\> $cla>)",
    "[docs](https://example.org/a<$cla>)",
    "[docs](https://example.org/a\\<$cla>)",
    `[docs](${issue}$cla)`,
    `<${issue}$cla>`,
    '[docs](https://example.org/"$cla)',
    `[summary [docs]](${issue}$cla)`,
    `[summary \\] docs](${issue}$cla)`,
    "[type `]`](" + issue + "$cla)",
    "[type ``[ ` ] ]``](" + issue + "$cla)",
    "[outer [type `[`]](" + issue + "$cla)",
    `[docs]\n\n[docs]: ${issue}$cla`,
    `[docs]\n\n[docs]: \t\n ${issue}$cla`,
    `${issue}https://example.net/?q=$cla`,
  ];
  for (const host of ["example.org", "127.0.0.1", "[::1]"]) {
    for (const port of ["0", "8080", "65535"]) {
      literal.push(`https://${host}:${port}/$cla`);
    }
    for (const port of ["65536", "123456", "00080", "-1"]) {
      separate.push(`https://${host}:${port}/$cla`);
    }
  }
  for (const separator of ["｜", "<", ">", "，", "—", "…"]) {
    separate.push(`https://example.org/path${separator}$cla`);
    literal.push(
      `https://example.org/path(a${separator}$cla)`,
      `[docs](https://example.org/path${separator}$cla)`,
    );
  }
  for (const prefix of adjacent) {
    literal.push(
      `${prefix}[b](<https://example.net/a $cla>)`,
      `${prefix}[b](<https://example.net/a\\> $cla>)`,
    );
    separate.push(`${prefix}[b](<https://example.net/a b>) $cla`);
  }
  const classify = (text: string) =>
    hasSkillOutsideWebAddresses(text, [{ start: text.indexOf("$cla") }]);
  for (const address of ["(https://a.co)", "https://github.com/a/b，"]) {
    expect(classify(`${address.repeat(16_000)}$cla`)).toBe(true);
  }
  expect(separate.map(classify)).toEqual(separate.map(() => true));
  expect(literal.map(classify)).toEqual(literal.map(() => false));
  const { matchMarkdownWebLinks } = await import("../../components/markdown-web-links.ts");
  for (const text of [...separate, ...literal]) {
    const position = text.indexOf("$cla");
    const inside = matchMarkdownWebLinks(text).matches.some(
      ({ index, sourceEnd }) => index <= position && position < sourceEnd,
    );
    expect(classify(text), text).toBe(!inside);
  }
});
