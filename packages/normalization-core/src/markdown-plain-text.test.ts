import { describe, expect, it } from "vitest";
import { flattenMarkdownToPlainText, stripInlineLinks } from "./markdown-plain-text.js";

describe("flattenMarkdownToPlainText", () => {
  it.each([
    ["fences", "a\n````\n```\nx\n```\n````x\nx\n`````\n~~~\nx\n~~~~\n```\nx\n```\nb", "a b"],
    ["code", "**`_i_`** [`**/*`](u`v`) `[x](y)`\0``\0`a`` ````z````", "_i_ **/* [x](y)\0\0`a `"],
    [
      "links and escaped image markers",
      String.raw`Read the [deployment guide](https://example.com/deploy), \![important](note.md), \\![diagram](image.png)`,
      String.raw`Read the deployment guide, \!important, \\diagram`,
    ],
    ["images", "Status ![green check](https://example.com/check.png)", "Status green check"],
    [
      "linked code followed by code",
      "Use [`dict`](https://docs.python.org/3/library/stdtypes.html#dict)`.get()` and [`list`](https://docs.python.org/3/library/stdtypes.html#list)`.append()`.",
      "Use dict.get() and list.append().",
    ],
    [
      "code beside linked code with literal backticks",
      "`prefix`[`**/*`](url)[`.ts`](other) and ``a`b``",
      "prefix**/*.ts and a`b",
    ],
    [
      "literal links and images in double-backtick code",
      "Use ``[`name`](help.md)`` and ``![plot](plot.png)``. See [docs](guide.md).",
      "Use [`name`](help.md) and ![plot](plot.png). See docs.",
    ],
    ["code after an escaped backtick", "\\``[x](url)`", "\\``[x](url)`"],
    ["mismatched backtick runs around a link", "``[x](url)`", "``x`"],
    [
      "a link between paragraphs with unmatched backticks",
      "The first marker is ``.\n\nSee [docs](guide.md).\n\nThe second marker is ``.",
      "The first marker is ``. See docs. The second marker is ``.",
    ],
    ["a blank line with whitespace", "`one\r\n \t\r\ntwo`", "`one two`"],
    ["a soft break inside code", "``one\n[docs](guide.md)``", "one [docs](guide.md)"],
    [
      "separate list items with unmatched backticks",
      "- First ``\n- [docs](guide.md)\n- Last ``",
      "First `` docs Last ``",
    ],
    [
      "numbered and nested items",
      "1. First ``\n   + [docs](guide.md)\n2) Last ``",
      "First `` docs Last ``",
    ],
    [
      "a nested item indented to a tab stop",
      "- First ``\n   \t- [docs](guide.md) ``",
      "First `` docs ``",
    ],
    [
      "an indented continuation beyond the tab stop",
      "- First ``\n   \t  - [docs](guide.md) ``",
      "First - [docs](guide.md)",
    ],
    [
      "a heading ending before a link",
      "## First ``\n[docs](guide.md)\nLast ``",
      "First `` docs Last ``",
    ],
    [
      "heading punctuation in a link label inside a list",
      "- [# Getting started](guide.md)\n- Next",
      "# Getting started Next",
    ],
    ["a single linked heading example", "[## Example](guide.md)", "## Example"],
    [
      "a heading containing a link label and a quoted image label",
      "## [# Guide](g)\n> ![### Photo](p)",
      "# Guide ### Photo",
    ],
    ["a new quote between runs", "First ``\n> [docs](guide.md)\nLast ``", "First `` docs Last ``"],
    [
      "indented code and ordinary headings inside quotes",
      ">     # keep this comment\n> >     - keep this bullet\n> > \t+ literal\n> # Title",
      "# keep this comment - keep this bullet + literal Title",
    ],
    [
      "a tab after a list marker inside nested quotes",
      ">> -\tone `abc\n>> \t     - [docs](x)`",
      "one abc - [docs](x)",
    ],
    [
      "a list in a quote",
      "> - First ``\r\n> - [docs](guide.md)\r\n> - Last ``",
      "First `` docs Last ``",
    ],
    [
      "a soft break inside the same quote",
      "> Use ``one\n> [docs](guide.md)``.",
      "Use one [docs](guide.md).",
    ],
    [
      "a multiline link continuing a quote without a marker",
      "> Follow [the\nguide](https://docs.example/test).\n\nSee `item`.",
      "Follow the guide. See item.",
    ],
    ["a lazy quote continuation", "> Use `one\n[docs](guide.md)`.", "Use one [docs](guide.md)."],
    [
      "a noninitial ordinal continuing a quote without its marker",
      "> Use `one\n2. [docs](u)`.",
      "Use one 2. [docs](u).",
    ],
    [
      "a lazy quote continuation and a sibling ordered item",
      "1. > Use ``one\n   2) [docs](u)``.\n2. See [more](v).",
      "Use one 2) [docs](u). See more.",
    ],
    [
      "quote markers at three columns and literal greater-than signs at four",
      "> Use `one\n   > [docs](u)`.\n\n> Use `one\n    > [docs](u)`.",
      "Use one [docs](u). Use one > [docs](u).",
    ],
    [
      "indentation relative to a list item or outer quote",
      "- > Use `one\n      > [docs](u)`.\n\n> > Use `one\n>     > [docs](u)`.",
      "Use one > [docs](u). Use one > [docs](u).",
    ],
    [
      "a quoted soft break inside a list item",
      "- > Use `one\n  > [docs](u)`. See [more](v).",
      "Use one [docs](u). See more.",
    ],
    [
      "alternating quotes and ordered items with a wrapped code example",
      "> 1. > Use ``one `two`\r\n>    > ![pic](p)``.",
      "Use one `two` ![pic](p).",
    ],
    [
      "new items and deeper quotes interrupt code even at the same overall indentation",
      "- > First `one\n- > [two](u)`\n- > Third `three\n  >> [four](v)`",
      "First `one two` Third `three four`",
    ],
    [
      "an ordinal that cannot start a list mid-paragraph",
      "Use `one\n*\n1.\n2. [docs](guide.md)`.",
      "Use one * 1. 2. [docs](guide.md).",
    ],
    [
      "indented code at the start of a quoted list item",
      "> -     # keep\n\n-     > literal\n\nSee `x`.",
      "# keep > literal See x.",
    ],
    [
      "an indented list marker with more than four spaces of padding",
      "Example:\n\n    -     --flag\n\nSee `x`.",
      "Example: - --flag See x.",
    ],
    ["a tab-indented marker without inline code", "Example:\n\n\t2) --flag", "Example: 2) --flag"],
    [
      "indented code relative to a quote and a list item",
      ">     +     keep\n\n- Item\n      -     --flag\n\nSee `x`.",
      "+ keep Item - --flag See x.",
    ],
    [
      "a list after a blank line and code indented relative to its parent",
      "- Item\n\n    -     child\n\n- Item\n\n      -     literal\n\nSee `x`.",
      "Item child Item - literal See x.",
    ],
    [
      "a noninitial ordinal inside a paragraph and an ordered sublist after a blank",
      "- Item\n    2) literal\n\n    2) child",
      "Item 2) literal child",
    ],
    [
      "an empty list item separated from an indented marker by a whitespace-only line",
      "-\n  \n    -     --flag\n2) next",
      "- --flag next",
    ],
    [
      "a single-dash heading followed by an indented marker",
      "Heading\n-\n\n    -     --flag",
      "Heading - --flag",
    ],
    [
      "indented punctuation on continuation lines",
      "Use `one\n    - [a](x)\n    > [b](y)\n    ## [c](z)`.",
      "Use one - [a](x) > [b](y) ## [c](z).",
    ],
    [
      "separate table cells with unmatched backticks",
      "| First `` | [docs](guide.md) | Last `` |\n|---|---|---|\n| a | b | c |",
      "First `` docs Last `` a b c",
    ],
    [
      "detached markers in a short row, a complete span in a full row and unmatched runs in a long row",
      [
        "| A | B | C |",
        "|---|---|---|",
        "| Start `` | [docs](guide.md) `` |",
        "| Next `` | [page](p) `` | D | E |",
        "| End `` | [real](r) ` | F | G |",
      ].join("\n"),
      "A B C Start `` docs `` Next | [page](p) D E End `` real ` F G",
    ],
    [
      "a soft break inside the same list item",
      "- Use ``one\n  [docs](guide.md)``.\n- See [next](next.md).",
      "Use one [docs](guide.md). See next.",
    ],
    [
      "nested link label brackets",
      "Read the [Report [Q3 [draft]]](https://example.com/r) and then deploy.",
      "Read the Report [Q3 [draft]] and then deploy.",
    ],
    [
      "balanced destination parentheses",
      "Read the [report](https://example.com/report_(Q3_(final))) and then deploy.",
      "Read the report and then deploy.",
    ],
    [
      "escaped destination parentheses",
      "Read the [report](https://example.com/report\\)Q3) and then deploy.",
      "Read the report and then deploy.",
    ],
    [
      "images with balanced destination parentheses",
      "Status ![check](https://example.com/check_(1).png) done",
      "Status check done",
    ],
    ["empty link labels", "Keep [](https://example.com) here", "Keep [](https://example.com) here"],
    ["link titles", 'See [docs](https://example.com "Docs (v2)") now', "See docs now"],
    [
      "quoted link titles with unbalanced parentheses",
      "See [docs](https://example.com \"Docs (v2\") and [guide](https://example.com 'Guide v2)') now",
      "See docs and guide now",
    ],
    ["parenthesized link titles", "See [docs](https://example.com (Docs v2)) now", "See docs now"],
    [
      "angle-bracket link destinations",
      "See [docs](<https://example.com/a b(>) now",
      "See docs now",
    ],
    [
      "linked images whose destination holds a bracket",
      "Badge [![build](https://example.com/badge[.svg)](https://ci.example.com) ok",
      "Badge build ok",
    ],
    [
      "linked images whose title holds a bracket",
      'Badge [![build](https://example.com/badge.svg "Build [main")](https://ci.example.com) ok',
      "Badge build ok",
    ],
    [
      "non-breaking spaces inside bare link destinations",
      "Read [docs](https://example.com/a b) now",
      "Read docs now",
    ],
    [
      "non-breaking spaces inside link destinations with parentheses",
      "Read [docs](https://example.com/a(b c)) now",
      "Read docs now",
    ],
    [
      "unclosed link destinations",
      "Keep [this](https://example.com/open( text",
      "Keep [this](https://example.com/open( text",
    ],
    [
      "block markers, nested quotes, line boundaries, and inline comparisons",
      "# Heading\n- bullet\n+ plus\n* star\n2) numbered\n> quote\n>quoted\n>> deep\n>>>tight\n> > spaced\n> >>mixed\n>\r\n    > literal\nNext a > b\n\\>escaped\n#Heading\n-bullet",
      "Heading bullet plus star numbered quote quoted deep tight spaced mixed > literal Next a > b \\>escaped #Heading -bullet",
    ],
    [
      "table headers, alignment delimiters, and cells",
      "# Homepage Review\n| Navigation | Feature |\n| :--- | ---: |\n| **Home** | [Search](https://example.com) |\n\nAfter | prose",
      "Homepage Review Navigation Feature Home Search After | prose",
    ],
    [
      "tables without outer pipes and literal pipes inside cells",
      "Command | Meaning\n--- | ---\n`a|b` | a\\|b\n`a | b` | example\n\nDone",
      "Command Meaning a|b a|b a | b example Done",
    ],
    [
      "literal pipes inside wider code runs beside real links",
      "| Command | Meaning |\n| --- | --- |\n| ``a `x` | b`` | [docs](guide.md) |\n| `a | [x](u)` | [y](v) |",
      "Command Meaning a `x` | b docs a | [x](u) y",
    ],
    [
      "padded pipes at the edges of table code",
      "Command | Meaning\n--- | ---\n| Type `a | ` | Example |\n| Use `` | a `word` here`` now | [ref](v) |",
      "Command Meaning Type a | Example Use | a `word` here now ref",
    ],
    [
      "literal links beside padded pipes and real links between unmatched table runs",
      [
        "Command | Meaning",
        "--- | ---",
        "| Type `[docs](u) then | ` | Example |",
        "| [ref](v) | Use `` | then ![pic](p)`` here |",
        "| Type ` | [docs](u) and [more](m) ` | Example |",
        "| First `` | [docs](u) `` |",
      ].join("\n"),
      "Command Meaning Type [docs](u) then | Example ref Use | then ![pic](p) here Type | [docs](u) and [more](m) Example First `` docs ``",
    ],
    [
      "literal links in code surrounded by table cell prose",
      "Command | Meaning\n--- | ---\n| Use `a | [x](u)` | Example |\n| Try ``a `b` | ![x](u)`` here | [help](v) |\n| Also `| [x](u)` | `[y](v) |` here |",
      "Command Meaning Use a | [x](u) Example Try a `b` | ![x](u) here help Also | [x](u) [y](v) | here",
    ],
    [
      "full rows containing literal link and image examples between pipes",
      [
        "Command | Meaning",
        "--- | ---",
        "| Show ` | [docs](u) | literally ` | OK |",
        "| [help](v) | Show `` | ![pic](p) | [docs](u) `` |",
        "| Show ` | [docs](u) ` | OK |",
      ].join("\n"),
      "Command Meaning Show | [docs](u) | literally OK help Show | ![pic](p) | [docs](u) Show | [docs](u) OK",
    ],
    [
      "complete code with text after a link in a short table row",
      [
        "Command | Meaning | Notes | Status",
        "--- | --- | --- | ---",
        "| Show ` | [docs](u) | literally ` | OK |",
        "| Show `` | ![pic](p) | [docs](u) `` | [help](v) |",
      ].join("\n"),
      "Command Meaning Notes Status Show | [docs](u) | literally OK Show | ![pic](p) | [docs](u) help",
    ],
    [
      "multiline code with only an escaped pipe after a table",
      "A | B\n--- | ---\nUse `one \\| two\n[docs](u)`. See [more](v).\nOutside | prose",
      "A B Use one \\| two [docs](u). See more. Outside | prose",
    ],
    [
      "a pipe on the opening line of multiline code after a table",
      "A | B\n--- | ---\nUse `one | two\n[docs](u)`. See [more](v).",
      "A B Use one | two [docs](u). See more.",
    ],
    [
      "a table header and delimiter inside multiline code",
      "Use `one\nA | B\n--- | ---\n[docs](u)`.",
      "Use one A | B --- | --- [docs](u).",
    ],
    [
      "a literal backslash before the closing backtick after a table example",
      "Use `one\nA | B\n--- | ---\n[docs](u) C:\\`",
      "Use one A | B --- | --- [docs](u) C:\\",
    ],
    [
      "a table cell with a backtick inside a link destination",
      "Use `one\nA | B\n--- | ---\n[docs](u`v) | yes",
      "Use `one A B docs yes",
    ],
    [
      "a code closer inside an apparent destination following literal table syntax",
      "Use `one\nA | B\n--- | ---\n[docs](u`)",
      "Use one A | B --- | --- [docs](u)",
    ],
    [
      "a pipe after the code closer on a prose line beyond the table body",
      "Use `one\nA | B\n--- | ---\nend\n[docs](u`) | [tom](v)",
      "Use one A | B --- | --- end [docs](u) | tom",
    ],
    [
      "a fresh table header after prose still owns its link destinations",
      "Use `one\nA | B\n--- | ---\nend\n[docs](u`) | [tom](v)\n--- | ---\nX | Y",
      "Use `one A B end docs tom X Y",
    ],
    [
      "a wider code closer in an apparent image destination before real links and code",
      "Use ``one\nA | B\n--- | ---\n![pic](u``). See [docs](v) and `[text](w)`.",
      "Use one A | B --- | --- ![pic](u). See docs and [text](w).",
    ],
    [
      "a closing run between two shorter markers on the same line",
      "Use ``one\nA | B\n--- | ---\na ` b [docs](u)``. Then `x`.",
      "Use one A | B --- | --- a ` b [docs](u). Then x.",
    ],
    [
      "backticks in a table link destination before a separate code example",
      "A | B\n--- | ---\nStart | `one\n[other](`v`) | okay\nUse `one\nX | Y\n--- | ---\n[docs](u)`.",
      "A B Start `one other okay Use one X | Y --- | --- [docs](u).",
    ],
    [
      "a prose pipe before multiline code containing a table",
      "Use A | B and `one\nC | D\n--- | ---\n[docs](u)`.",
      "Use A | B and one C | D --- | --- [docs](u).",
    ],
    [
      "a literal pipe ends a table before more prose with pipes",
      "A | B\n--- | ---\nUse `a | b`.\nOutside | prose",
      "A B Use a | b. Outside | prose",
    ],
    [
      "surrounding pipes remain literal after an image example ends a table",
      "A | B\n--- | ---\nShow `` | ![pic](p)``.\n| [next](v) | OK |",
      "A B Show | ![pic](p). | next | OK |",
    ],
    [
      "a mismatched delimiter does not turn prose into table cells",
      "A | B | C\n--- | ---\nUse A | B and `one\nC | D\n--- | ---\n[docs](u)`.",
      "A | B | C --- | --- Use A | B and one C | D --- | --- [docs](u).",
    ],
    [
      "a literal table between an opening line with a pipe and a standalone closing marker",
      "Use `one | two\nA | B\n--- | ---\n[docs](u)\n`",
      "Use one | two A | B --- | --- [docs](u)",
    ],
    [
      "two literal tables in consecutive code spans that share a line",
      "Use `one\nA | B\n--- | ---\n[docs](u)` and `two\nC | D\n--- | ---\n[more](v)`.",
      "Use one A | B --- | --- [docs](u) and two C | D --- | --- [more](v).",
    ],
    [
      "bordered rows inside a wider span between real tables",
      "A | B\n--- | ---\nUse ``one\n| C | D |\n| --- | --- |\n| `x` | [docs](u) |\ntwo``.\nE | F\n--- | ---\n`G` | [help](h)",
      "A B Use one | C | D | | --- | --- | | `x` | [docs](u) | two. E F G help",
    ],
    [
      "a real table between unmatched markers in different paragraphs",
      "Start `one\nA | B\n--- | ---\n[C](u) | D\n\n[help](h)`.",
      "Start `one A B C D help`.",
    ],
    [
      "a second table after prose with a literal pipe",
      "A | B\n--- | ---\nUse `a | b`.\nC | D\n--- | ---\nE | F",
      "A B Use a | b. C D E F",
    ],
    [
      "a delimiter-shaped value inside a continuous table",
      "A | B\n--- | ---\nX | Y\n--- | ---\nC | D",
      "A B X Y --- --- C D",
    ],
    [
      "a table row with an unmatched run before a paragraph break",
      "A | B\n--- | ---\nStart `` | [docs](u)\n\n[more](v)``",
      "A B Start `` docs more``",
    ],
    [
      "a table row with an unmatched run before code and a link destination in the next row",
      "A | B\n--- | ---\nStart ` | [docs](u)\n`ok` | [more](v`x)",
      "A B Start ` docs ok more",
    ],
    [
      "an unmatched prose backtick before a table with a complete code cell",
      "Use `one\nA | B\n--- | ---\n`ok` | [docs](u)",
      "Use `one A B ok docs",
    ],
    [
      "an escaped backtick in prose after a complete table row",
      "A | B\n--- | ---\nStart ` | [docs](u)\n| X | Y |\nSee \\`here.",
      "A B Start ` docs X Y See \\`here.",
    ],
    [
      "an unmatched table marker before a backtick in a later link destination",
      "A | B\n--- | ---\nStart ` | [docs](u)\n| X | Y |\nSee [other](v`x)",
      "A B Start ` docs X Y See other",
    ],
    [
      "a prose separator after the closing marker of a multiline code span",
      "A | B\n--- | ---\nUse `one | two\n[docs](u)` | [help](v).",
      "A B Use one | two [docs](u) | help.",
    ],
    [
      "a second code example after the closing marker of a multiline span",
      "A | B\n--- | ---\nUse `one | two\nx | [docs](u)`. Type ``a`b``. See [text](u`x).",
      "A B Use one | two x | [docs](u). Type a`b. See text.",
    ],
    [
      "a bordered row separates an unmatched marker from later multiline code",
      "A | B\n--- | ---\nStart ` | [docs](u)\n| X | Y |\nUse `one\n[docs](u)`.",
      "A B Start ` docs X Y Use one [docs](u).",
    ],
    [
      "a rejected span leaves the next opener available to protect literal table syntax",
      "A | B\n--- | ---\nStart ` | [docs](u)\n| X | Y |\nUse `one | two\nC | D\n--- | ---\n[docs](u)`.",
      "A B Start ` docs X Y Use one | two C | D --- | --- [docs](u).",
    ],
    [
      "a pipe inside code before a multiline example following a table",
      "A | B\n--- | ---\nUse `a | b` and `one\n[docs](u) | two`.",
      "A B Use a | b and one [docs](u) | two.",
    ],
    [
      "short rows with complete code and following table cells",
      [
        "Command | Meaning",
        "--- | ---",
        "| Show ` | [docs](u)` inline |",
        "| Show `` | ![pic](p)``. |",
        "| ` | [docs](u) ` |",
        "| [next](v) | OK |",
      ].join("\n"),
      "Command Meaning Show | [docs](u) inline Show | ![pic](p). | [docs](u) next OK",
    ],
    [
      "unmatched table runs next to a complete code cell",
      [
        "A | B | C",
        "--- | --- | ---",
        "| First `` | [docs](u) `` | ``a | b`` |",
        "| First ` | `[docs](u)` |",
        "| Show ` | `. | `[docs](u)` |",
      ].join("\n"),
      "A B C First `` docs `` a | b First ` [docs](u) Show | . [docs](u)",
    ],
    [
      "table separators outside link destinations and titles",
      'Command | Meaning\n--- | ---\n| [Docs](u`v) | `ok` |\n| ![Fig](a(b|c) "see `x` | y") | `ok` |',
      "Command Meaning Docs ok Fig ok",
    ],
    [
      "non-table pipes and mismatched delimiters",
      "Keep a | b\n\nA | B\n--- | --- | ---",
      "Keep a | b A | B --- | --- | ---",
    ],
    [
      "block boundaries after a table",
      "| A | B |\n| --- | --- |\n| x | y |\n# Choose a | b\n- Keep c | d\n1. Keep e | f\n> Quote g | h",
      "A B x y Choose a | b Keep c | d Keep e | f Quote g | h",
    ],
    [
      "block markers do not establish table headers",
      "# Choose a | b\n--- | ---\n- Keep c | d\n--- | ---",
      "Choose a | b --- | --- Keep c | d --- | ---",
    ],
    ["indented table-shaped code", "    A | B\n    --- | ---\n    a | b", "A | B --- | --- a | b"],
    ["emphasis", "**bold** _italic_ ~~struck~~", "bold italic struck"],
    ["wider opener preference", "__a_ _b__", "a_ _b"],
    ["shorter opener fallback", "__a_", "_a"],
    ["unmatched closing marker", "_a__", "a_"],
    ["unconsumed emphasis markers", "___a___ ***b***", "_a_ *b*"],
    ["adjacent underscore spans", "_a__b_", "a_b_"],
    ["internal underscores", "_a_b_", "a_b"],
    [
      "whitespace beside emphasis markers",
      "_ x_ _x _ * x* *x * ~~ x~~",
      "_ x_ _x _ * x* *x * ~~ x~~",
    ],
    ["multiline emphasis", "_a\nb_ **c\nd** ~~e\nf~~", "a b c d e f"],
    ["astral letter boundaries", "𐐀_x_ _x_𐐀", "𐐀_x_ _x_𐐀"],
    ["emoji emphasis boundaries", "🦞_x_🦞", "🦞x🦞"],
    ["combining mark boundaries", "e\u0301_x_", "e\u0301x"],
    ["Unicode whitespace boundaries", "_\u00a0x_ _x\ufeff_", "_ x_ _x _"],
    ["literal backslashes before emphasis", "\\_x_", "\\x"],
    [
      "literal underscores and tildes",
      "Use foo_bar_baz from ~/.openclaw",
      "Use foo_bar_baz from ~/.openclaw",
    ],
    ["multiline whitespace", "a\n\n b\tc\n````\nx", "a b c ` x"],
  ])("flattens %s", (_label, input, expected) => {
    expect(flattenMarkdownToPlainText(input)).toBe(expected);
  });

  it("keeps the literal text of code spans across quoted lines", () => {
    let seed = 0x196690;
    const draw = (limit: number) => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    const atoms = ["__init__", "**/*.ts", "> note", "a`b", "x > y"];
    for (let sample = 0; sample < 32; sample++) {
      const lines = Array.from({ length: 1 + draw(4) }, () => {
        const quote = Array.from({ length: draw(4) }, () => (draw(2) ? "> " : ">")).join("");
        const spans = Array.from({ length: 1 + draw(3) }, () => {
          const literal = Array.from({ length: 1 + draw(3) }, () => atoms[draw(atoms.length)]).join(
            "/",
          );
          const ticks = literal.includes("`") || draw(2) ? "``" : "`";
          return { literal, markdown: `${ticks}${literal}${ticks}` };
        });
        return {
          markdown: quote + spans.map((span) => span.markdown).join(" "),
          plain: spans.map((span) => span.literal).join(" "),
        };
      });
      const markdown = lines.map((line) => line.markdown).join("\n");
      expect(flattenMarkdownToPlainText(markdown), markdown).toBe(
        lines.map((line) => line.plain).join(" "),
      );
    }
  });

  it.each(["*", "_", "~~"])("preserves repeated unmatched %s openers", (marker) => {
    const text = ` ${marker}field`.repeat(8_192);
    expect(flattenMarkdownToPlainText(text)).toBe(text.trim());
  });

  it("flattens deeply nested links without exhausting the stack", () => {
    const depth = 20_000;
    const input = `${"[".repeat(depth)}deep${"](https://example.com)".repeat(depth)} end`;
    expect(flattenMarkdownToPlainText(input)).toBe("deep end");
  });
});

describe("stripInlineLinks", () => {
  it.each([
    [
      "Use `one\r\nA | B\r\n--- | ---\r\n![pic](u`). ![real](v)",
      "Use `one\r\nA | B\r\n--- | ---\r\n![pic](u`). real",
      "Use `one\r\nA | B\r\n--- | ---\r\n![pic](u`). ",
    ],
    [
      "Use ``one\r\nA | B\r\n--- | ---\r\n![pic](p) C:\\``. ![real](r)",
      "Use ``one\r\nA | B\r\n--- | ---\r\n![pic](p) C:\\``. real",
      "Use ``one\r\nA | B\r\n--- | ---\r\n![pic](p) C:\\``. ",
    ],
    [
      "A | B\n--- | ---\nUse `a | b`.\nX | Y and `z\nC | D\n--- | ---\n![pic](p)`. ![real](r)",
      "A | B\n--- | ---\nUse `a | b`.\nX | Y and `z\nC | D\n--- | ---\n![pic](p)`. real",
      "A | B\n--- | ---\nUse `a | b`.\nX | Y and `z\nC | D\n--- | ---\n![pic](p)`. ",
    ],
    [
      "Use `one\r\nA | B\r\n--- | ---\r\n![pic](p)`. ![real](r)",
      "Use `one\r\nA | B\r\n--- | ---\r\n![pic](p)`. real",
      "Use `one\r\nA | B\r\n--- | ---\r\n![pic](p)`. ",
    ],
    [
      "A | B\r\n--- | ---\r\nTry ``a `b` | c\r\n![pic](p)``. ![real](r)",
      "A | B\r\n--- | ---\r\nTry ``a `b` | c\r\n![pic](p)``. real",
      "A | B\r\n--- | ---\r\nTry ``a `b` | c\r\n![pic](p)``. ",
    ],
    [
      "- > Use `one\n  > ![pic](p)` with [docs](u).",
      "- > Use `one\n  > ![pic](p)` with docs.",
      "- > Use `one\n  > ![pic](p)` with docs.",
    ],
    [
      "A | B\n--- | ---\n`![x](u) | ` | [docs](v)\nFirst ` | ![pic](p)`\nNext ` | ![pic](p) `",
      "A | B\n--- | ---\n`![x](u) | ` | docs\nFirst ` | ![pic](p)`\nNext ` | ![pic](p) `",
      "A | B\n--- | ---\n`![x](u) | ` | docs\nFirst ` | ![pic](p)`\nNext ` | ![pic](p) `",
    ],
    [
      "A | B\n--- | ---\n| First ` | ![pic](p)` |\nNext ` | ![pic](p) `",
      "A | B\n--- | ---\n| First ` | ![pic](p)` |\nNext ` | pic `",
      "A | B\n--- | ---\n| First ` | ![pic](p)` |\nNext ` |  `",
    ],
    [
      "- First ``\n- ![plot](plot.png)\n- Last ``",
      "- First ``\n- plot\n- Last ``",
      "- First ``\n- \n- Last ``",
    ],
    [
      String.raw`[![build](https://example.com/badge[.svg)](https://ci.example.com)\![important](note.md)\\![diagram](image.png)[](https://example.com)`,
      String.raw`build\!important\\diagram[](https://example.com)`,
      String.raw`\!important\\[](https://example.com)`,
    ],
    [
      "![Check [docs](guide.md) and ![badge](build.svg)](checks.png)[next](guide.md)",
      "Check docs and badgenext",
      "next",
    ],
  ])("preserves label and omit output for %s", (input, labels, omitted) => {
    expect(stripInlineLinks(input)).toBe(labels);
    expect(stripInlineLinks(input, { images: "omit" })).toBe(omitted);
  });
});
