import { expect, it } from "vitest";
import * as text from "./text-projection.js";

const project = (...filters: text.TextFilter[]) => text.createTextProjection(filters);
const expectUpdate = (actual: text.TextProjection, value: string, delta: string | null = value) =>
  expect(actual).toEqual({ text: value, delta });
const replaceFilter = (token: string, pattern: RegExp, replacement = ""): text.TextFilter => ({
  activationTokens: [token],
  transform: (value) => value.replace(pattern, replacement),
});
const checkpointFilter = (
  token: string,
  transform: (value: string) => string,
): text.TextFilter => ({
  activationTokens: [token],
  transform,
  checkpoint: (value, boundary) => ({
    text: transform(value),
    retainStart: boundary,
    retainedOutputStart: boundary,
  }),
});
function replay(filter: text.TextFilter, chunks: string[], expected: string) {
  const projection = project(filter);
  let delivered = "";
  for (const chunk of chunks) {
    const result = projection.append(chunk);
    delivered = result.delta === null ? result.text : delivered + result.delta;
    expect(delivered).toBe(result.text);
  }
  expect(projection.text).toBe(expected);
}

it("activates split markers, reprojects completed syntax, and replaces the source", () => {
  const projection = project(replaceFilter("<private>", /<private>[\s\S]*?<\/private>/gi));
  expectUpdate(projection.append("Before <PRI"), "Before <PRI");
  expectUpdate(projection.append("VATE>secret"), "Before <PRIVATE>secret", "VATE>secret");
  expectUpdate(projection.append("</PRIVATE>after"), "Before after", null);
  expectUpdate(projection.append("."), "Before after.", ".");
  expectUpdate(projection.replace("Fresh "), "Fresh ", null);
  expectUpdate(projection.append("reply"), "Fresh reply", "reply");
  expect(projection).toMatchObject({ source: "Fresh reply", text: "Fresh reply" });
});

it("rechecks downstream activation when a preceding filter joins a marker", () => {
  const filters: text.TextFilter[] = [
    replaceFilter("<cut>", /<cut>.*?<\/cut>/g),
    replaceFilter("BEGIN", /BEGIN.*?END/g),
  ];
  const projection = project(...filters);
  projection.append("Before BE<cut>hidden");
  expectUpdate(projection.append("</cut>GIN private ENDafter"), "Before after", null);
  expect(text.applyTextFilters(projection.source, filters)).toBe("Before after");
});

it("preserves an append when downstream filtering cancels an intermediate correction", () => {
  const projection = project(
    replaceFilter("<cut>", /<cut>.*?<\/cut>/g),
    replaceFilter("<cut>", /<cut>.*/g),
  );
  expectUpdate(projection.append("Ready <cut>hidden"), "Ready ");
  expectUpdate(projection.append("</cut>reply"), "Ready reply", "reply");
  expectUpdate(projection.replace("Ready reply"), "Ready reply", null);
});

it("keeps settled equal-length rewrites when later checkpoint windows are unchanged", () => {
  const projection = project(checkpointFilter("@", (value) => value.replaceAll("@", "!")));
  expectUpdate(projection.append("@first\n"), "!first\n");
  expectUpdate(projection.append("second\n"), "!first\nsecond\n", "second\n");
  expectUpdate(projection.append("third\n"), "!first\nsecond\nthird\n", "third\n");
  expectUpdate(projection.replace("fresh\n"), "fresh\n", null);
  expectUpdate(projection.append("@next\n"), "fresh\n!next\n", "!next\n");
});

it("restores a transformed prefix through chained checkpoints", () => {
  const projection = project(
    checkpointFilter("secret", (value) => value),
    {
      activationTokens: ["secret"],
      transform: (value) => (value.endsWith("!") ? value : value.replace("secret ", "")),
    },
    checkpointFilter("A", (value) => value.replaceAll("A", "@")),
  );
  expectUpdate(projection.append("secret A\n\nB\n\nC"), "@\n\nB\n\nC");
  expectUpdate(projection.append("!"), "secret @\n\nB\n\nC!", null);
  expectUpdate(projection.append(" tail"), "@\n\nB\n\nC! tail", null);
});

it.each(["none", "start", "both"] as const)("trims %s across whitespace boundaries", (mode) => {
  const filter = text.trimTextFilter(mode);
  const projection = project(filter);
  let source = "";
  let delivered = "";
  for (const delta of [" \r", "\n\u00a0", " A ", "\t", "B\r", "\n", " C", "  "]) {
    source += delta;
    const result = projection.append(delta);
    const expected =
      mode === "both" ? source.trim() : mode === "start" ? source.trimStart() : source;
    expectUpdate(result, expected, expected.slice(delivered.length));
    expect(projection.matchesTrimmedSource).toBe(expected === source.trim());
    delivered = expected;
  }
  expectUpdate(projection.replace(" \tReset \n"), filter.transform(" \tReset \n"), null);
  expect(projection.append("end").text).toBe(filter.transform(" \tReset \nend"));
});

it("distinguishes preserved indentation and equal-length rewrites from trimmed source", () => {
  const projection = project(
    replaceFilter("swap", /swap/, "edit"),
    text.trimTextFilter("both", { preserveCodeIndentation: true }),
  );
  for (const source of ["\u00a0plain \n", "    code\n", " swap ", "\t\n"]) {
    projection.replace(source);
    expect(projection.matchesTrimmedSource).toBe(projection.text === source.trim());
    projection.append(" tail");
    expect(projection.matchesTrimmedSource).toBe(projection.text === `${source} tail`.trim());
  }
  const padding = project(replaceFilter("\n", /^\n/), text.trimTextFilter("both"));
  padding.append("\nSame ");
  expect(padding.matchesTrimmedSource).toBe(true);
});

it("removes only leading empty lines", () => {
  const projection = project(text.leadingEmptyLinesTextFilter);
  expectUpdate(projection.append(" \r"), "");
  expectUpdate(projection.append("\n\t\n"), "");
  expectUpdate(projection.append("  C"), "  C");
  expectUpdate(projection.append("\n D"), "  C\n D", "\n D");
  expectUpdate(projection.replace("\n  Reset"), "  Reset", null);
});

const link = '[x](url "see `a  b` suffix")';

it.each([
  ["Intro `a b\nx`\n---:\n\nIntro `a  b\nx`\n---:", "Intro `a b\nx`\n---:"],
  [
    "Intro `a b\nx` | y\n--- | ---\n\nIntro `a  b\nx` | y\n--- | ---",
    "Intro `a b\nx` | y\n--- | ---",
  ],
  ["- `a  b`\n\n- `a b`\n\n- `a b`", "- `a  b`\n\n- `a b`"],
  ["- `a  b`\r\n\r\n- `a b`\r\n\r\n- `a b`", "- `a  b`\r\n\r\n- `a b`"],
  ["- `a b`\n\n- `a  b`", "- `a b`\n\n- `a  b`"],
  [
    "![label `a  b`][id]\n\n![label `a b`][id]\n\n[id]: /url\n\nDone. More.",
    "![label `a  b`][id]\n\n[id]: /url\n\nDone. More.",
  ],
  [
    "[id]: /image\n\n    log\n2. Build\n\n   - Test\n\n    - Test\n\n![label `a  b`][id]\n\n![label `a b`][id]",
    "[id]: /image\n\n    log\n2. Build\n\n   - Test\n\n![label `a  b`][id]",
  ],
  [
    "    log\n2. Build\n\n![label `a  b`][id]\n\n![label `a b`][id]\n\n    log2\n3. Ship\n\n[id]: /image",
    "    log\n2. Build\n\n![label `a  b`][id]\n\n    log2\n3. Ship\n\n[id]: /image",
  ],
  [
    "    log\n2. Build\n\n   - ![label `a  b`][id]\n\n    - ![label `a b`][id]\n\n[id]: /image",
    "    log\n2. Build\n\n   - ![label `a  b`][id]\n\n[id]: /image",
  ],
  ["A\n\nA\n\n    code\n\n    code", "A\n\n    code\n\n    code"],
  ["Status ready.\n\n  Status ready.", "Status ready."],
  ["Start\n\n  Done.\n\n Done.\n\nNext", "Start\n\n  Done.\n\nNext"],
  ["1. Build\n\n   1) Test\n\n1) Test", "1. Build\n\n   1) Test\n\n1) Test"],
  ["- Build\n\n  - Test\n\n- Test", "- Build\n\n  - Test\n\n- Test"],
  ["- Build\n\n  - Test\n\n   - Test", "- Build\n\n  - Test"],
  [
    "  ~~~text\n   x\n  ~~~\n2. Build\n\n   - Test\n\n    - Test",
    "  ~~~text\n   x\n  ~~~\n2. Build\n\n   - Test",
  ],
  ["    log\n2. Build\n\n   - Test\n\n    - Test", "    log\n2. Build\n\n   - Test"],
  [
    "    log\n2. Root\n\n       -  Test\n\n   -  Test\n\n     -  Test",
    "    log\n2. Root\n\n       -  Test\n\n   -  Test",
  ],
  [
    "~~~text\nlog\n~~~\n2. Build\n\n  - Test\n\n   - Test\n\n     - Child",
    "~~~text\nlog\n~~~\n2. Build\n\n  - Test\n\n     - Child",
  ],
  [
    "2. Build\n\n  - Test\n\n   - Test\n\n      - Child\n        - Grandchild",
    "2. Build\n\n  - Test\n\n      - Child\n        - Grandchild",
  ],
  ["Intro.\n\n- Test\n\n - Test\n\n      - Child", "Intro.\n\n - Test\n\n      - Child"],
  ["- Test\n\n - Test\n\n      - Child", "- Test\n\n - Test\n\n      - Child"],
  ["- Test\n\n - Test\n\n       log", "- Test\n\n - Test\n\n       log"],
  ["- Test\n\n - Test\n\n - Test\n\n  - Child", "- Test\n\n - Test\n\n  - Child"],
  [
    "- Test\r\n\r\n - Test\r\n\r\n   Note\r\n   More\r\n  - Check",
    "- Test\r\n\r\n - Test\r\n\r\n   Note\r\n   More\r\n  - Check",
  ],
  [
    "- Build\n\n  - Test\n\n   - Test\n\n     Note\n    - Check",
    "- Build\n\n   - Test\n\n     Note\n    - Check",
  ],
  [
    "Intro.\n\n- Test\n\n - Test\n\n   - Child\n\n    - Child\n\n      Note\n  Detail\n     - Check",
    "Intro.\n\n - Test\n\n    - Child\n\n      Note\n  Detail\n     - Check",
  ],
  [
    "- Build\n\n - Test\n\n  - Test\n\n    Note\n   - Check",
    "- Build\n\n - Test\n\n  - Test\n\n    Note\n   - Check",
  ],
  [
    "~~~text\nlog\n~~~\n2. Build\n\n   - Test\n\n    - Test\n\n      Note\n     - Check",
    "~~~text\nlog\n~~~\n2. Build\n\n    - Test\n\n      Note\n     - Check",
  ],
  ["Intro.\n\n- Test\n\n - Test\n\n - Test\n\n  - Child", "Intro.\n\n - Test\n\n  - Child"],
  [
    "Intro.\n\n  1) Test\n\n 1) Test\n\n     1) Test\n\n    - Child",
    "Intro.\n\n 1) Test\n\n     1) Test\n\n    - Child",
  ],
  [
    "- Build\n\n - Test\n\n  - Test\n\n    Note\n\n   - Child",
    "- Build\n\n - Test\n\n  - Test\n\n    Note\n\n   - Child",
  ],
  ["- Build\n\n - Test\n\n  - Test\n\n   - Test\n\n- Child", "- Build\n\n - Test\n\n- Child"],
  [
    "    log\n2. Build\n\n -  Test\n\n-  Test\n\n   Note",
    "    log\n2. Build\n\n-  Test\n\n   Note",
  ],
  ["Intro.\n\n- Test\n\n - Test\n\n       log", "Intro.\n\n - Test\n\n       log"],
  [
    "2. Build\n\n  - Test\n\n   - Test\n\n    - Child",
    "2. Build\n\n  - Test\n\n   - Test\n\n    - Child",
  ],
  [
    "~~~text\nlog\n~~~\n2. Build\n\n  - Test\n\n   - Test\n\n        - Child",
    "~~~text\nlog\n~~~\n2. Build\n\n  - Test\n\n   - Test\n\n        - Child",
  ],
  [
    "    - Example\n\n    - Example\n\nReady.\n\nReady.",
    "    - Example\n\n    - Example\n\nReady.",
  ],
  [
    "~~~text\nlog\n~~~\n2. Build\n\n   - Test\n\n    - Test",
    "~~~text\nlog\n~~~\n2. Build\n\n   - Test",
  ],
  [
    "```js\r\nlog()\r\n```\r\n9) Build\r\n\r\n   - Test `x`\r\n\r\n- Test `x`",
    "```js\r\nlog()\r\n```\r\n9) Build\r\n\r\n   - Test `x`\r\n\r\n- Test `x`",
  ],
  [
    "- Build\n\n  - Test\n    - Child\n\n   - Test\n     - Child",
    "- Build\n\n  - Test\n    - Child",
  ],
  ["  - Build\n\n  - Test\n\n  - Test", "  - Build\n\n  - Test"],
  ["- Build\n\n   - Test\n\n  - Test\n\n    - Child", "- Build\n\n  - Test\n\n    - Child"],
  ["- Build\n\n  - Test\n\n   - Test\n\n  - Check", "- Build\n\n  - Test\n\n  - Check"],
  ["- Build\n\n  -\n    Test\n\n-\n  Test", "- Build\n\n  -\n    Test\n\n-\n  Test"],
  [
    "- Build\n\n    -\n      Read `a  b`\n\n  -\n    Read `a  b`",
    "- Build\n\n    -\n      Read `a  b`",
  ],
  ["- Build\n\n   - Test\n\n  - Test\n\nDone.", "- Build\n\n   - Test\n\nDone."],
  [
    "1. Build\r\n\r\n   2)\r\n      Test\r\n\r\n2)\r\n   Test\r\n\r\nDone.",
    "1. Build\r\n\r\n   2)\r\n      Test\r\n\r\n2)\r\n   Test\r\n\r\nDone.",
  ],
  ["- App\n\n  - Test\n\n    - Test\n\n    - Test", "- App\n\n  - Test\n\n    - Test"],
  [
    "Steps:\r\n\r\nSteps:\r\n\r\n1. Build\r\n\r\n\r\n   - Install\r\n   - Configure",
    "Steps:\r\n\r\n1. Build\r\n\r\n   - Install\r\n   - Configure",
  ],
  ["A\n\nA\n\n \n\nB", "A\n\n\n\nB"],
  ["\0\0\0\n\nA\n\nA\n\n`x`\0`y` `x`", "\0\0\0\n\nA\n\n`x`\0`y` `x`"],
  [`Ready.\n\nReady.\n\n${link}\n\n${link} more`, `Ready.\n\n${link}\n\n${link} more`],
  ["A\r\n\r\nA\r\n\r\nB", "A\r\n\r\nB"],
  ["A\r\nB\r\n\r\nA\r\nB", "A\r\nB"],
  ["A\n\nA\n\n```\n", "A\n\n```\n"],
])("preserves canonical separators and whitespace %#", (source, expected) => {
  expect(text.duplicateParagraphTextFilter.transform(source)).toBe(expected);
  const partitions = [
    source.split(""),
    ...Array.from({ length: source.length + 1 }, (_, i) => [source.slice(0, i), source.slice(i)]),
  ];
  for (const chunks of partitions) {
    replay(text.duplicateParagraphTextFilter, chunks, expected);
  }
});

it.each([
  "- Build\n\n  - Test\n    - Child\n\n   - Test\n   - Child",
  "- Build\n\n  - Test\n    - Child\n\n  - Test\n  - Child",
  "Intro\n\n- Test\n  - Child\n\n- Test - Child",
  "- Test - A\n- B\n\n- Test\n- A - B",
  "Steps\n- Test\n  - Child\n\nSteps\n- Test\n- Child",
  "> - Test\n>   - Child\n\n> - Test\n> - Child",
  "~~~text\nlog\n~~~\n2. Build\n\n   - Test\n\n- Test",
  "    log\n2. Build\n\n   - ![label `a  b`][id]\n\n    - ![label `a b`][id]",
  "    log\n2. Build\n\n    [id]: /image\n\n   - ![label `a  b`][id]\n\n    - ![label `a b`][id]",
])("preserves distinct list items in a matching paragraph %#", (source) => {
  const filter = text.duplicateParagraphTextFilter;
  const stream = project(filter);
  for (const chunk of [source, "\n\nDone."]) {
    stream.append(chunk);
    expect(stream.text).toBe(stream.source);
    expect(filter.transform(stream.source)).toBe(stream.source);
  }
});

it("keeps the list context when previewing a duplicate after indented code", () => {
  const first = "- A\n\n      code\n  -\n\n    - A";
  const stream = project(text.duplicateParagraphTextFilter);
  expect(stream.append(first).text).toBe(first);
  expect(stream.append("\n\n   - A").text).toBe(first);
  expect(stream.append("\n\n    - A").text).toBe(first);
});

it("rechecks earlier list images when a definition arrives after growing prose", () => {
  const first = "    log\n2. Build\n\n   - ![label `a  b`][id]";
  const pair = first + "\n\n    - ![label `a b`][id]";
  const tail = "\n\n    log2\n3. Ship\n\nNext ";
  const stream = project(text.duplicateParagraphTextFilter);
  stream.append(pair + tail);
  expectUpdate(stream.append("word"), pair + tail + "word", "word");
  const definition = "\n\n[id]: /image";
  expectUpdate(stream.append(definition), first + tail + "word" + definition, null);
  expectUpdate(stream.replace(pair + tail), pair + tail, null);
});

it("resolves image references when a split definition title closes after the list", () => {
  const first = "    log\n10) Build\n\n    - ![label `a  b`][id]";
  const pair = first + "\n\n     - ![label `a b`][id]";
  const title = '\n\n[id]: /image "' + "x".repeat(2100);
  const stream = project(text.duplicateParagraphTextFilter);
  expect(stream.append(pair + title).text).toBe(pair + title);
  expectUpdate(stream.append('"'), first + title + '"', null);
});

it.each([
  ['"', '"'],
  ["'", "'"],
  ["(", ")"],
])("rechecks image references after a long title closes with %s", (open, close) => {
  const first = "~~~text\n\nEcho\n\nEcho\n\n~~~\n\n![label `a  b`][id]";
  const pair = first + "\n\n![label `a b`][id]";
  const title = "\n\n[id]: /image " + open;
  const content = "x".repeat(2100);
  const stream = project(text.duplicateParagraphTextFilter);
  expectUpdate(stream.append(pair + title), pair + title);
  expectUpdate(stream.append(content), pair + title + content, content);
  expectUpdate(stream.append(close), first + title + content + close, null);
});

it("rechecks Markdown structure after a separately streamed soft line break", () => {
  const first = "    log\n2. Build\n\nReady.\n\n![label `a  b`][id]";
  const source = first.replace("Ready.", "Ready.\n\nReady.") + "\n\n![label `a b`][id]\n\nNext ";
  const expectedBefore = first + "\n\n![label `a b`][id]\n\nNext";
  const stream = project(text.duplicateParagraphTextFilter);
  expect(stream.append(source).text).toBe(expectedBefore);
  expectUpdate(stream.append("\n"), expectedBefore, "");
  expectUpdate(stream.append("Next word."), expectedBefore + " \nNext word.", " \nNext word.");
  expectUpdate(stream.append("\n"), expectedBefore + " \nNext word.", "");
  expectUpdate(stream.append("\n"), expectedBefore + " \nNext word.", "");
  expectUpdate(
    stream.append("[id]: /image"),
    first + "\n\nNext \nNext word.\n\n[id]: /image",
    null,
  );
});

it.each(["1", "- 1", "1. - 1"])("preserves indented code after a split %s) marker", (marker) => {
  const stream = project(text.duplicateParagraphTextFilter);
  const prefix = "    log\n\nA\n\n" + marker + ")";
  stream.append("    log\n\nA\n\nA\n\n" + marker);
  expectUpdate(stream.append(")"), prefix, ")");
  expectUpdate(stream.append("\t\t\t"), prefix, "");
  expectUpdate(stream.append("\u00a0"), prefix + "\t\t\t\u00a0", "\t\t\t\u00a0");
});

it("keeps paragraph context when whitespace follows a quoted list marker", () => {
  const stream = project(text.duplicateParagraphTextFilter);
  stream.append("A\n\nA\n\nx\n >4)");
  expectUpdate(stream.append("\t\t"), "A\n\nx\n >4)", "");
  expectUpdate(stream.append("\u00a0"), "A\n\nx\n >4)", "");
});

it("rechecks table delimiters before buffering trailing whitespace", () => {
  const first = "Intro `x\ny  z` | q\n--- | ---";
  const second = "Intro `x\ny z` | q\n--- | ---";
  const stream = project(text.duplicateParagraphTextFilter);
  expect(stream.append("A\n\nA\n\n" + first + "\n\n" + second).text).toBe("A\n\n" + first);
  expect(stream.append("\u00a0").text).toBe("A\n\n" + first + "\n\n" + second);
});

it("preserves generated fenced code while collapsing surrounding duplicate prose", () => {
  for (const marker of ["`", "~"]) {
    for (const newline of ["\n", "\r\n"]) {
      for (const position of [0, 1, 2]) {
        for (const indent of ["", "    "]) {
          const separator = newline.repeat(2);
          const fence = marker.repeat(indent ? 4 : 3);
          const repeated = Array.from({ length: indent ? 3 : 2 }, () => indent + "retry()").join(
            separator,
          );
          const code = fence + "text" + newline + repeated + newline + fence;
          const prose = "Status ready.";
          const repeatedProse = Array.from({ length: 3 }, () => prose).join(separator);
          const source = [
            ...(position > 0 ? [repeatedProse] : []),
            code,
            ...(position < 2 ? [repeatedProse] : []),
          ].join(separator);
          const expected = [
            ...(position > 0 ? [prose] : []),
            code,
            ...(position < 2 ? [prose] : []),
          ].join(separator);
          expect(
            text.duplicateParagraphTextFilter.transform(source),
            JSON.stringify({ marker, newline, position, indent }),
          ).toBe(expected);
          const partitions = [
            source.split(""),
            Array.from({ length: Math.ceil(source.length / 7) }, (_, i) =>
              source.slice(i * 7, i * 7 + 7),
            ),
            ...Array.from({ length: source.length + 1 }, (_, i) => [
              source.slice(0, i),
              source.slice(i),
            ]),
          ];
          for (const chunks of partitions) {
            replay(text.duplicateParagraphTextFilter, chunks, expected);
          }
        }
      }
    }
  }
});

it.each([
  ["A\n\n\nB\n\nB", "A\n\nB", " changes", "A\n\n\nB\n\nB changes", null],
  ["A\n\nA", "A", " B\n\nA B", "A\n\nA B", "\n\nA B"],
] as const)(
  "reconciles diverging provisional duplicates %#",
  (initial, first, suffix, expected, delta) => {
    const projection = project(text.duplicateParagraphTextFilter);
    expectUpdate(projection.append(initial), first);
    expectUpdate(projection.append(suffix), expected, delta);
    expectUpdate(projection.replace("  New\n\nNew"), "New", null);
    expectUpdate(projection.append("\n\nLast "), "New\n\nLast", "\n\nLast");
    expectUpdate(projection.append("word"), "New\n\nLast word", " word");
  },
);
