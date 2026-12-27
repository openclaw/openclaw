import { expect, it, onTestFinished, vi } from "vitest";
/* @vitest-environment jsdom */
import { mountSolid } from "../test-helpers/mount-solid.ts";
import type { CommandPaletteItem } from "./command-palette-catalog-search.ts";
import { CommandPaletteResult } from "./command-palette-result.tsx";

const item: CommandPaletteItem = {
  id: "session-fixture",
  label: "Needle session",
  category: "messages",
  icon: "messageSquare",
  action: "session:agent:main:fixture",
  session: { key: "agent:main:fixture", kind: "direct", updatedAt: 1 },
};
type Agent = Parameters<typeof CommandPaletteResult>[0]["agent"];
function renderResult(overrides: Partial<CommandPaletteItem>, query: string, agent?: Agent) {
  const props = { item: { ...item, ...overrides }, query, agent };
  return mountSolid(() => <CommandPaletteResult {...props} />).container;
}

it.each([
  ["İstanbul needle", "NEEDLE", "needle"],
  ["Literal [a+b] query", "[a+b]", "[a+b]"],
  ["<img src=x onerror=alert(1)> needle", "<img", "<img"],
])("highlights literal text safely in %s", (label, query, expected) => {
  const container = renderResult({ label }, query);
  expect(container.querySelector("mark")?.textContent).toBe(expected);
  expect(container.querySelector(".cmd-palette__item-title")?.textContent?.trim()).toBe(label);
  expect(container.querySelector(".cmd-palette__item-title img")).toBeNull();
});

it("renders only passive inline markup in message descriptions", () => {
  const description =
    "<img src=x onerror=alert(1)> **Bold *needle***, ~~old~~, `config` [guide](https://example.com) ![diagram](https://example.com/image.png) **&lt;script&gt;**\n\n| A | B |\n| --- | --- |\n| one | two |";
  const snippet = renderResult({ description }, "needle").querySelector(".cmd-palette__item-desc")!;
  for (const [selector, text] of Object.entries({
    "strong em mark": "needle",
    s: "old",
    code: "config",
  })) {
    expect(snippet.querySelector(selector)?.textContent).toBe(text);
  }
  for (const text of ["guide", "diagram", "<script>"]) {
    expect(snippet.textContent).toContain(text);
  }
  expect(snippet.querySelector("a, img, script, table, pre, p")).toBeNull();
});

it("keeps catalog descriptions literal", () => {
  const description = "**Literal** description";
  const snippet = renderResult(
    { session: undefined, category: "skills", description },
    "Literal",
  ).querySelector(".cmd-palette__item-desc")!;
  expect(snippet.textContent).toBe(description);
  expect(snippet.querySelector("strong")).toBeNull();
});

it.each([
  ["See ![A &amp; B](https://example.com/image.png).", "&", "See A & B."],
  ["See [**ex**ample](https://example.co).", "example", "See example (https://example.co)."],
  ["See [guide](https://example.com/café).", "café", "See guide (https://example.com/café)."],
  ["See ![diagram](https://例.テスト/図).", "テスト", "See diagram (https://例.テスト/図)."],
  ["See <https://example.com/caf%C3%A9>.", "%C3%A9", "See https://example.com/caf%C3%A9."],
  ["See [**example guide**](https://example.com/docs).", "example", "See example guide."],
])("keeps a passive match cue for %s", (description, query, expected) => {
  const container = renderResult({ description }, query);
  const snippet = container.querySelector(".cmd-palette__item-desc")!;
  expect(snippet.textContent).toBe(expected);
  expect(snippet.querySelector("mark")?.textContent?.toLowerCase()).toBe(query.toLowerCase());
  expect(snippet.querySelector("a, img")).toBeNull();
});

it.each([
  ["photos restic", "See photos [guide](https://example.com/restic).", true],
  ["photos restic", "See [photos](https://example.com/restic).", true],
  ["photos restic", "See [guide](https://example.com/restic).", true],
  ["app", "See [webapp](https://app.example.com/login).", true],
  ["photos restic", "See photos, restic [guide](https://example.com/restic).", false],
  ["photos restic", "See photos of a [guide](https://example.com/login).", false],
])("explains a match for %s in %s (address shown: %s)", (query, snippet, shown) => {
  const container = renderResult(
    {
      description: snippet,
      messageHit: {
        sessionKey: "agent:main:fixture",
        sessionId: "fixture",
        messageId: "message",
        role: "user",
        timestamp: 1,
        snippet,
        score: 1,
      },
    },
    query,
  );
  const description = container.querySelector(".cmd-palette__item-desc")!;
  expect(description.textContent).toBe(
    snippet.replace(/\[(.+)\](\(.+\))/u, shown ? "$1 $2" : "$1"),
  );
  expect(description.querySelector("a, img")).toBeNull();
});

it.each([
  [
    "photos restic",
    "See photos [album](https://example.com/photos) [guide](https://example.com/restic).",
    "See photos album guide (https://example.com/restic).",
  ],
  [
    "restic",
    "See [first](https://example.com/restic) [second](https://example.org/restic).",
    "See first (https://example.com/restic) second.",
  ],
  [
    "photos restic",
    "See [album](https://example.com/photos) [guide](https://example.com/photos/restic).",
    "See album guide (https://example.com/photos/restic).",
  ],
  [
    "photos restic",
    "See [album](https://example.com/photos) [guide](https://example.com/restic).",
    "See album (https://example.com/photos) guide (https://example.com/restic).",
  ],
  [
    "docker-compose restic",
    "Use [docker](https://docs.docker.com) compose with [the guide](https://example.com/restic).",
    "Use docker compose with the guide (https://example.com/restic).",
  ],
  [
    "docker-compose red blue",
    '[docker](https://example.com/red/blue "docker compose") compose [guide](https://example.org/red/blue)',
    "docker compose guide (https://example.org/red/blue)",
  ],
  [
    "docker-compose red blue",
    '[docker](https://example.com/red/blue "docker compose") compose',
    "docker compose … docker (https://example.com/red/blue)",
  ],
  [
    "docker-compose hub",
    "Install [docker](https://hub.example.com/start) compose, then read the [notes](https://example.org/news).",
    "Install docker compose, then read the notes. … docker (https://hub.example.com/start)",
  ],
  [
    "docker-compose red blue",
    "[docker](https://example.com/red/blue) compose [a](https://example.org/red) [b](https://example.org/blue)",
    "docker compose a b … docker (https://example.com/red/blue)",
  ],
  [
    "docker-compose red nightly-backup",
    '[docker](https://example.com/red "docker compose") compose [guide](https://example.org/nightly) backup',
    "docker compose guide (https://example.org/nightly) backup … docker (https://example.com/red)",
  ],
  [
    "compose-docker backup",
    "Run the backup, see [docker](https://example.com/start) and compose",
    "Run the backup, see docker and compose",
  ],
  ["docker-compose red-compose", "[docker](https://example.com/red) compose", "docker compose"],
  [
    "docker-compose x red blue green",
    `[docker](https://x.io/) compose ${["p1", "p2", "p3", "red", "blue", "green", "p4", "p5", "p6", "p7", "p8", "p9"].map((page) => `[a](https://x.io/${page})`).join(" ")}`,
    "docker compose a a a a (https://x.io/red) a (https://x.io/blue) a (https://x.io/green) a a a a a a",
  ],
  [
    "still",
    "… doctor --fix` still works. Then run `openclaw status` again.",
    "… doctor --fixstill works. Then runopenclaw status` again.",
  ],
  ["restic", "… Path:`./restic` for backups.", "… Path:./restic for backups."],
  ["restic", "… Path:`./restic` for daily `backup …", "… Path:./restic for daily `backup …"],
  [
    "restic",
    "… Command:` restic --help ` prints every flag before you …",
    "… Command:restic --help prints every flag before you …",
  ],
  ["restic", "… 使用`restic`备份到服务器。", "… 使用restic备份到服务器。"],
  [
    "rows",
    "… past-``shutdown_date`` rows use ``readRows`` only.",
    "… past-shutdown_date rows use readRows only.",
  ],
  [
    "runbook",
    "… iOS](https://example.com/ios) - Node runbook: Android",
    "… iOS - Node runbook: Android",
  ],
  [
    "platforms runbook",
    "… iOS](https://example.com/platforms) - Node runbook: Android",
    "… iOS (https://example.com/platforms) - Node runbook: Android",
  ],
  ["codex", "… see [Codex speed](https://example.com/codex/spe…", "… see Codex speed"],
  [
    "photos backup",
    "[album](https://example.com/a)[photos](https://example.com/b)backup",
    "albumphotosbackup",
  ],
  [
    "docker-compose red",
    "[**docker**hub](https://example.com/red) [docker](https://example.org) compose",
    "dockerhub (https://example.com/red) docker compose",
  ],
  [
    "docker-compose red",
    "x[**docker**](https://example.com/red) compose",
    "xdocker compose … docker (https://example.com/red)",
  ],
])("shows only the addresses %s needs in %s", (query, snippet, expected) => {
  const messageHit = {
    sessionKey: "agent:main:fixture",
    sessionId: "fixture",
    messageId: "message",
    role: "user",
    timestamp: 1,
    snippet,
    score: 1,
  } as const;
  const container = renderResult({ description: snippet, messageHit }, query);
  expect(container.querySelector(".cmd-palette__item-desc")!.textContent).toBe(expected);
});

it.each([
  ["after the link", "See [guide](https://example.com/restic) ", " restictools later"],
  [
    "inside the last address",
    "See [guide](https://example.com/restic) [map](https://example.com/",
    "/restictools) later",
  ],
])("adds the address when the same word is cut off %s", (_name, opening, rest) => {
  const snippet = opening.padEnd(152, "x") + rest;
  const messageHit = {
    sessionKey: "agent:main:fixture",
    sessionId: "fixture",
    messageId: "message",
    role: "user",
    timestamp: 1,
    snippet,
    score: 1,
  } as const;
  const description = `${snippet.slice(0, 159)}…`;
  expect(description.endsWith("restic…")).toBe(true);
  const container = renderResult({ description, messageHit }, "restic see");
  const text = container.querySelector(".cmd-palette__item-desc")!.textContent;
  expect(text).toContain("See guide (https://example.com/restic)");
  expect(text).not.toContain("map (");
});

it.each(["`", "~~"])("keeps a complete match at the cut after closing %s", (mark) => {
  const opening = "See [guide](https://example.com/restic) ".padEnd(152 - 2 * mark.length, "x");
  const snippet = `${opening} ${mark}restic${mark}s are done`;
  const messageHit = {
    sessionKey: "agent:main:fixture",
    sessionId: "fixture",
    messageId: "message",
    role: "user",
    timestamp: 1,
    snippet,
    score: 1,
  } as const;
  const description = `${snippet.slice(0, 159)}…`;
  expect(description.endsWith(`restic${mark}…`)).toBe(true);
  const container = renderResult({ description, messageHit }, "restic see");
  expect(container.querySelector(".cmd-palette__item-desc")!.textContent).toMatch(
    /^See guide x+ restic…$/u,
  );
});

it("renders a cut angle-bracket link without raw brackets or duplicate addresses", () => {
  const opening = `${"photos ".padEnd(130, "x")} [a](<https://example.com/restic`;
  const uncut = renderResult(
    {
      description: `${opening}…`,
      messageHit: {
        sessionKey: "agent:main:fixture",
        sessionId: "fixture",
        messageId: "message",
        role: "user",
        timestamp: 1,
        snippet: `${opening}tools>) later restic`,
        score: 1,
      },
    },
    "restic photos",
  );
  const uncutText = uncut.querySelector(".cmd-palette__item-desc")!.textContent;
  expect(uncutText).not.toMatch(/\[a\]|<|>/u);
  expect(uncutText).toMatch(/^photos x+ a$/u);

  const whole = renderResult(
    {
      description: `${opening}…`,
      messageHit: {
        sessionKey: "agent:main:fixture",
        sessionId: "fixture",
        messageId: "message",
        role: "user",
        timestamp: 1,
        snippet: `${opening}>) later`,
        score: 1,
      },
    },
    "restic photos",
  );
  const wholeText = whole.querySelector(".cmd-palette__item-desc")!.textContent;
  expect(wholeText).not.toMatch(/\[a\]|<|>/u);
  expect(wholeText).toContain("a (https://example.com/restic…)");
  expect(wholeText.match(/https:/gu)).toHaveLength(1);
});

it.each([
  ["at the end of an uncut message", "delimiter `](`", "delimiter ]("],
  ["after an opening ellipsis", "… `](`", "… ]("],
])("keeps intact inline code ]( unchanged %s", (_name, snippet, expected) => {
  const container = renderResult(
    {
      description: snippet,
      messageHit: {
        sessionKey: "agent:main:fixture",
        sessionId: "fixture",
        messageId: "message",
        role: "user",
        timestamp: 1,
        snippet,
        score: 1,
      },
    },
    "delimiter",
  );
  const description = container.querySelector(".cmd-palette__item-desc")!;
  expect(description.textContent).toBe(expected);
  expect(description.querySelector("code")?.textContent).toBe("](");
});

it("drops trailing context when it would push a match into the ellipsis", () => {
  const wide = "W".repeat(30);
  const snippet = `${"notes ".repeat(28)}${wide} followed by more text that wraps onto a third line`;
  const descriptors = [
    [HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 200 }],
    [HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 36 }],
    [
      HTMLElement.prototype,
      "scrollHeight",
      {
        configurable: true,
        get(this: HTMLElement) {
          return (this.textContent?.length ?? 0) > wide.length ? 54 : 36;
        },
      },
    ],
    [
      HTMLElement.prototype,
      "getBoundingClientRect",
      {
        configurable: true,
        value: () => ({ top: 0, bottom: 36, left: 0, right: 200 }) as DOMRect,
      },
    ],
    [
      Range.prototype,
      "getClientRects",
      {
        configurable: true,
        value: () => [{ top: 18, bottom: 36, left: 0, right: 196 }] as unknown as DOMRectList,
      },
    ],
    [
      window,
      "getComputedStyle",
      {
        configurable: true,
        value: vi.fn(
          () => ({ direction: "ltr", fontSize: "12px", lineHeight: "18px" }) as CSSStyleDeclaration,
        ),
      },
    ],
  ] as const;
  const originals = descriptors.map(
    ([target, key]) => [target, key, Object.getOwnPropertyDescriptor(target, key)] as const,
  );
  for (const [target, key, descriptor] of descriptors) {
    Object.defineProperty(target, key, descriptor);
  }
  onTestFinished(() => {
    for (const [target, key, descriptor] of originals) {
      if (descriptor) {
        Object.defineProperty(target, key, descriptor);
      } else {
        Reflect.deleteProperty(target, key);
      }
    }
  });

  const container = renderResult(
    {
      description: `${snippet.slice(0, 159)}…`,
      messageHit: {
        sessionKey: "agent:main:fixture",
        sessionId: "fixture",
        messageId: "message",
        role: "user",
        timestamp: 1,
        snippet,
        score: 1,
      },
    },
    wide,
  );
  const shown = container.querySelectorAll(
    ".cmd-palette__item-desc:not(.cmd-palette__item-desc--measured)",
  );
  expect(shown).toHaveLength(1);
  expect(shown[0]!.textContent).toBe(wide);
});

it("keeps code formatting around a whole word that touches other text", () => {
  const snippet = "… Config sample: x:`restic`x is valid.";
  const messageHit = {
    sessionKey: "agent:main:fixture",
    sessionId: "fixture",
    messageId: "message",
    role: "user",
    timestamp: 1,
    snippet,
    score: 1,
  } as const;
  const container = renderResult({ description: snippet, messageHit }, "restic valid");
  expect(container.querySelector(".cmd-palette__item-desc code")?.textContent).toBe("restic");
});

it.each([true, false])("uses only explicit session ownership: %s", (hasOwner) => {
  const actor = { type: "human", id: "owner", label: "Current owner" } as const;
  const container = renderResult(
    {
      session: {
        ...item.session!,
        createdActor: { type: "human", id: "creator", label: "Former owner" },
        owner: hasOwner ? { actor } : undefined,
      },
    },
    "needle",
    hasOwner ? { id: "main", name: "Assistant" } : { id: "main" },
  );
  expect(container.textContent).not.toContain("Former owner");
  if (hasOwner) {
    expect(container.textContent).toContain("Owned by Current owner");
    expect(container.querySelector(".cmd-palette__owner")).not.toBeNull();
  } else {
    expect(container.querySelector(".cmd-palette__owner")).toBeNull();
  }
});
