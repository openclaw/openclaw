import { expect, it } from "vitest";
import { conversationCheckpoints } from "./conversation-checkpoints.js";

const key = "agent:main:sample";
const through = 1_800_000_000_000;
const iso = new Date(through).toISOString();
const original = "00000000-0000-4000-8000-000000000001";
const different = "00000000-0000-4000-8000-000000000002";
const verified = "00000000-0000-4000-8000-000000000003";
const unrelated = "00000000-0000-4000-8000-000000000004";
const nextReceipt = "00000000-0000-4000-8000-000000000005";
const unpublished = "00000000-0000-4000-8000-000000000007";
const receiptId = "00000000-0000-4000-8000-000000000008";
const otherRow = `${key}:child\t${iso}\t${through + 1}\t00000000-0000-4000-8000-000000000006`;
const title = "Knowledge scribe checkpoint · Learn from conversations";
function note(n: number, body: string) {
  return {
    title: n === 1 ? title : title + " · Part " + n,
    body,
    id: "page" + n,
    revision: 1,
    hash: "hash" + n,
  };
}
const receipts = {
  windowId: (name: string, boundary: number) =>
    name === key && boundary === through ? original : different,
  confirmsRefresh: (refresh: string, request: string, marker: number) =>
    refresh === verified && request === original && marker === through + 5,
};

it.each(["", ":", ".", " —"])(
  "rolls over the exact key with separator %j without touching its neighbor",
  (separator) => {
    for (const delta of [-1000, 0]) {
      for (const size of [0, 10_000, 23_000]) {
        const old = new Date(through + delta).toISOString();
        const tail = note(
          2,
          [otherRow, `- ${key}${separator} ${old}`, "x".repeat(size)].join("\n"),
        );
        const root = note(1, `${key}\t${iso}\t\t${original}\n${"x".repeat(23_000)}`);
        const pages = new Map([
          [1, root],
          [2, tail],
        ]);
        const saved = conversationCheckpoints(pages, receipts)(key);
        expect(saved.cursor).toMatchObject({ through, requestId: original });
        const result = saved.write(through + 1000, through + 2000, different);
        const dest = size ? 3 : 2;
        expect(result.title).toBe(note(dest, "").title);
        pages.set(dest, note(dest, result.body));
        expect(pages.get(2)!.body.split("\n")[0]).toBe(otherRow);
        const next = conversationCheckpoints(pages, receipts);
        expect(next(key).cursor).toEqual({
          through: through + 1000,
          listedAt: through + 2000,
          requestId: different,
        });
        expect(next(key + ":child").cursor?.through).toBe(through);
      }
    }
  },
);

it("uses the full canonical key before considering legacy aliases", () => {
  const full = key + "[blue]";
  const page = note(1, [full, iso, through + 5, original].join("\t"));
  const find = conversationCheckpoints(new Map([[1, page]]), {
    ...receipts,
    windowId: (name) => (name === full ? original : different),
  });
  expect(find(full).cursor).toEqual({ through, listedAt: through + 5, requestId: original });
  expect(find(key).cursor).toBeUndefined();
});

it.each(["agent:main:signal:group:example=", "agent:main:project[blue]"])(
  "preserves the whole key in a receiptless two-column checkpoint for %s",
  (sessionKey) => {
    const page = note(1, `${sessionKey}\t${iso}`);
    const find = conversationCheckpoints(new Map([[1, page]]), receipts);
    expect(find(sessionKey).cursor?.through).toBe(through);
    expect(find(sessionKey.split(/[=[\]]/u)[0]!).cursor).toBeUndefined();
  },
);

it.each(["agent:main:signal:group:example=", "agent:main:project[blue]"])(
  "preserves the whole key in a receiptless checkpoint with empty activity for %s",
  (sessionKey) => {
    const page = note(1, `${sessionKey}\t${iso}\t`);
    const find = conversationCheckpoints(new Map([[1, page]]), receipts);
    expect(find(sessionKey).cursor?.through).toBe(through);
    expect(find(sessionKey.split(/[=[\]]/u)[0]!).cursor).toBeUndefined();
  },
);

it.each(["agent:main:signal:group:example=", "agent:main:project[blue]"])(
  "preserves the whole annotated legacy key for %s",
  (sessionKey) => {
    const row = `${sessionKey}\t${iso}\t2 lessons saved`;
    const notes = new Map([[1, note(1, row + "\n")]]);
    const resolve = conversationCheckpoints(notes, receipts);
    const saved = resolve(sessionKey);
    expect(saved.cursor).toEqual({ through, listedAt: undefined, requestId: undefined });
    expect(saved.write(through + 1, through + 5, nextReceipt).body.split("\n")).toContain(row);
  },
);

it("does not borrow a cursor from a neighboring structured key", () => {
  const neighbor = key + ".";
  const page = note(1, [neighbor, iso, through + 5, receiptId].join("\t"));
  const find = conversationCheckpoints(new Map([[1, page]]), receipts);
  expect(find(key).cursor).toBeUndefined();
  expect(find(neighbor).cursor?.through).toBe(through);
});

it.each([
  ["`KEY`", "2 lessons saved", ""],
  ["**KEY**", "2 lessons saved", ""],
  ['"KEY"', "2 lessons saved", ""],
  ["KEY:", "2 lessons saved", ""],
  ["KEY.", "2 lessons saved", ""],
  ["Chat", "KEY", ""],
  ["`KEY`", "", original],
])("reads the legacy tab row %s / %s / %s without replacing it", (label, activity, receipt) => {
  const row = [label.replace("KEY", key), iso, activity.replace("KEY", key), receipt].join("\t");
  const pages = new Map([[1, note(1, row + "\n")]]);
  const saved = conversationCheckpoints(pages, receipts)(key);
  expect(saved.cursor).toEqual({ through, requestId: receipt || undefined, listedAt: undefined });
  const result = saved.write(through + 1, through + 5, nextReceipt);
  expect(result.body.split("\n")[0]).toBe(row);
  pages.set(1, note(1, result.body));
  expect(conversationCheckpoints(pages, receipts)(key).cursor?.through).toBe(through + 1);
});

it.each([
  [key + ".", "", unrelated],
  [key + ":child", key, ""],
])(
  "does not use a neighboring row's receipt or remark as evidence for another key",
  (label, activity, receipt) => {
    const page = note(1, [label, iso, activity, receipt].join("\t"));
    expect(conversationCheckpoints(new Map([[1, page]]), receipts)(key).cursor).toBeUndefined();
  },
);

it("uses a verified observation only for its own window and marker, regardless of part order", () => {
  for (const [id, marker, refresh, confirmed] of [
    [original, 5, verified, true],
    [original, 6, verified, false],
    [unrelated, 5, verified, false],
    [original, 5, unpublished, false],
  ] as const) {
    const legacy = `${key}\t${iso}\t${through + 20}\t${original}`;
    const observation = [key, iso, through + marker, id, refresh].join("\t");
    for (const [root, tail] of [
      [legacy, observation],
      [observation, legacy],
    ] as const) {
      const pages = new Map([
        [2, note(2, tail)],
        [1, note(1, root)],
      ]);
      expect(conversationCheckpoints(pages, receipts)(key).cursor).toEqual({
        through,
        listedAt: through + (confirmed ? 5 : 20),
        requestId: original,
      });
    }
  }
});

it("preserves upstream truncation metadata through a verified split refresh", () => {
  const ordinary = [key, iso, through + 20, original, "truncated=2"].join("\t");
  const duplicate = [key, iso, through + 20, original].join("\t");
  const pages = new Map([
    [1, note(1, duplicate + "\n")],
    [2, note(2, ordinary + "\n")],
  ]);
  const saved = conversationCheckpoints(pages, receipts)(key);
  expect(saved.cursor?.truncatedCount).toBe(2);
  const updated = saved.write(through, through + 5, original, verified, 2);
  expect(updated.body.trimEnd().split("\t").slice(4)).toEqual(["truncated=2", verified]);
  pages.set(2, note(2, updated.body));
  expect(conversationCheckpoints(pages, receipts)(key).cursor).toEqual({
    through,
    listedAt: through + 5,
    requestId: original,
    truncatedCount: 2,
  });
});

it("does not treat a timestamp on a legacy tab skip as a saved boundary", () => {
  const line = `- ${key} — skipped\t${iso}`;
  const resolve = conversationCheckpoints(new Map([[1, note(1, line)]]), receipts);
  expect(() => resolve(key)).toThrow("is ambiguous");
});

it.each([
  "  through: ",
  "through:\t",
  "through: ",
  "- through: ",
  "- timestamp: ",
  "    cursor = ",
])("reads the entire skip entry up to the next chat (%j)", (field) => {
  const skip = `- ${key} — skipped\n  reason: empty\n\n  details: unavailable\n\n`;
  const resolve = (body: string) =>
    conversationCheckpoints(new Map([[1, note(1, skip + body + "\n" + otherRow)]]), receipts)(key);
  expect(() => resolve(field + iso)).toThrow("is ambiguous");
  expect(resolve("").cursor).toBeUndefined();
  expect(resolve(field + iso + "\n" + key + "\t" + iso).cursor?.through).toBe(through);
  expect(() =>
    resolve(field + iso + "\n" + key + "\t" + new Date(through - 1).toISOString()),
  ).toThrow("is ambiguous");
});

it.each(["same page", "rollover"])(
  "keeps a newer decorated cursor beside an older exact row on %s",
  (layout) => {
    const old = `${key}\t${new Date(through - 1000).toISOString()}`;
    const decorated = `\`${key}\`\t${iso}\t2 lessons`;
    const pages = new Map([
      [1, note(1, layout === "same page" ? old + "\n" + decorated : old)],
      ...(layout === "rollover" ? [[2, note(2, decorated)] as const] : []),
    ]);
    const saved = conversationCheckpoints(pages, receipts)(key);
    expect(saved.cursor?.through).toBe(through);
    const update = saved.write(through + 1, through + 5, nextReceipt);
    expect(update.body.split("\n")).toContain(decorated);
    const part = layout === "same page" ? 1 : 2;
    pages.set(part, note(part, update.body));
    expect(conversationCheckpoints(pages, receipts)(key).cursor?.through).toBe(through + 1);
  },
);

it.each([
  ["`KEY`", "2", ""],
  ["`KEY`", "learned", "Green release"],
  ["Chat", "KEY", "2 lessons"],
  ["Chat", "2 lessons", "KEY"],
  ["`KEY`", "2 lessons", original],
])("keeps a cursor with legacy note columns: %s / %s / %s", (label, activity, receipt) => {
  const row = [label, iso, activity, receipt].map((cell) => cell.replace("KEY", key)).join("\t");
  const saved = conversationCheckpoints(new Map([[1, note(1, row)]]), receipts)(key);
  expect(saved.cursor).toEqual({
    through,
    requestId: receipt === original ? receipt : undefined,
    listedAt: undefined,
  });
  const result = saved.write(through + 1, through + 5, nextReceipt);
  expect(result.body.split("\n")).toContain(row);
});

it.each([",", ";", "|"])("does not credit either key in a legacy %j pair", (separator) => {
  const pair = key + separator + key + ":child";
  const resolve = conversationCheckpoints(new Map([[1, note(1, pair + "\t" + iso)]]), receipts);
  expect(() => resolve(key)).toThrow("is ambiguous");
  expect(() => resolve(key + ":child")).toThrow("is ambiguous");
});

it("still reads a canonical tab row for a key without an agent prefix", () => {
  const page = note(1, ["external-session", iso, through + 5, original].join("\t"));
  expect(
    conversationCheckpoints(new Map([[1, page]]), receipts)("external-session").cursor,
  ).toEqual({
    through,
    listedAt: through + 5,
    requestId: undefined,
  });
});

it.each([false, true])(
  "retains a verified refresh beside an immutable remark with an older exact row: %s",
  (withOlderExact) => {
    const row = `\`${key}\`\t${iso}\t2 lessons\t${original}`;
    const old = `${key}\t${new Date(through - 1000).toISOString()}`;
    const pages = new Map([[1, note(1, (withOlderExact ? old + "\n" : "") + row)]]);
    const saved = conversationCheckpoints(pages, receipts)(key);
    expect(saved.cursor).toMatchObject({ through, requestId: original });
    const update = saved.write(through, through + 5, original, verified);
    expect(update.body.split("\n")).toContain(row);
    pages.set(1, note(1, update.body));
    expect(conversationCheckpoints(pages, receipts)(key).cursor).toEqual({
      through,
      requestId: original,
      listedAt: through + 5,
    });
  },
);

it("preserves a writer key containing another agent-like token", () => {
  const full = key + "[agent:main:blue]";
  const row = [full, iso, through + 5, original].join("\t");
  const find = conversationCheckpoints(new Map([[1, note(1, row)]]), {
    ...receipts,
    windowId: (name) => (name === full ? original : different),
  });
  expect(find(full).cursor).toEqual({ through, listedAt: through + 5, requestId: original });
  expect(find(key).cursor).toBeUndefined();
  expect(find("agent:main:blue").cursor).toBeUndefined();
});

it("resolves a legacy spelling using its original window receipt without rewriting it", () => {
  const row = [key + ":", iso, through + 5, original].join("\t");
  const find = conversationCheckpoints(new Map([[1, note(1, row)]]), receipts);
  expect(find(key).cursor).toEqual({ through, listedAt: through + 5, requestId: original });
  expect(find(key + ":").cursor).toBeUndefined();
  expect(find(key).write(through + 1, through + 5, nextReceipt).body).toContain(row + "\n");
});

it.each([
  "`KEY`\t2027-01-15T08:00:00",
  "Chat\tTIME\tskipped\tKEY",
  "KEY\tTIME\tnot processed",
  "- KEY — skipped\n\nsaved up to: TIME",
  "`KEY`\tTIME\n`KEY`\tLATER",
])("does not credit ambiguous legacy progress: %j", (layout) => {
  const row = layout
    .replaceAll("KEY", key)
    .replaceAll("TIME", iso)
    .replaceAll("LATER", new Date(through + 60_000).toISOString());
  const find = conversationCheckpoints(new Map([[1, note(1, row)]]), receipts);
  expect(() => find(key)).toThrow("is ambiguous");
});

it.each(["agent:main:signal:group:example=", "agent:main:project[blue]"])(
  "reads a legacy annotation mentioning another chat only for %s",
  (sessionKey) => {
    const other = "agent:main:other";
    const row = `${sessionKey}\t${iso}\tsee ${other}`;
    const resolve = conversationCheckpoints(new Map([[1, note(1, row + "\n")]]), receipts);
    const saved = resolve(sessionKey);
    expect(saved.cursor?.through).toBe(through);
    expect(saved.write(through + 1, through + 5, nextReceipt).body.split("\n")).toContain(row);
    expect(resolve(other).cursor).toBeUndefined();
  },
);

it.each(["agent:main:signal:group:example=", "agent:main:project[blue]"])(
  "rejects a newer timed skip for the exact key %s",
  (sessionKey) => {
    const later = new Date(through + 60_000).toISOString();
    const page = note(1, `${sessionKey}\t${iso}\n${sessionKey}\t${later}\tskipped\n`);
    const resolve = conversationCheckpoints(new Map([[1, page]]), receipts);
    expect(() => resolve(sessionKey)).toThrow("is ambiguous");
  },
);

it("reads explicit skip progress after a blank line and an unindented reason", () => {
  const page = note(1, `- ${key} — skipped\n\nreason: history unavailable\nthrough: ${iso}\n`);
  const resolve = conversationCheckpoints(new Map([[1, page]]), receipts);
  expect(() => resolve(key)).toThrow("is ambiguous");
});

it.each([
  ["agent:main:signal:group:example=", "agent:main:signal:group:example"],
  ["agent:main:project[blue]", "agent:main:project"],
])("retains a qualified Markdown skip for %s but not %s", (sessionKey, other) => {
  const later = new Date(through + 60_000).toISOString();
  const body =
    `${sessionKey}\t${iso}\n- ${sessionKey} — skipped\n\n` +
    `reason: history unavailable\nthrough: ${later}\n`;
  const resolve = conversationCheckpoints(new Map([[1, note(1, body)]]), receipts);
  expect(() => resolve(sessionKey)).toThrow("is ambiguous");
  expect(resolve(other).cursor).toBeUndefined();
});

it.each(["Last learned:", "Last read at:", "Last message time:", "saved up to"])(
  "retains %s after a blank line in an explicit skip",
  (label) => {
    const row = `- ${key} — skipped\n\n${label} ${iso}\n`;
    const resolve = conversationCheckpoints(new Map([[1, note(1, row)]]), receipts);
    expect(() => resolve(key)).toThrow("is ambiguous");
  },
);

it.each([key, `\`${key}\``])(
  "ignores a detached date but keeps qualified skip progress for %s",
  (label) => {
    const resolve = (progress: string) =>
      conversationCheckpoints(
        new Map([[1, note(1, `- ${label} — skipped\n\n${progress}\n`)]]),
        receipts,
      )(key);
    expect(resolve(iso).cursor).toBeUndefined();
    expect(() => resolve(`Last learned: ${iso}`)).toThrow("is ambiguous");
  },
);

it("does not credit a skipped activity just because the next column is a UUID", () => {
  const page = note(1, [key, iso, "skipped", unrelated].join("\t"));
  expect(() => conversationCheckpoints(new Map([[1, page]]), receipts)(key)).toThrow(
    "is ambiguous",
  );
});

it("keeps a completed cursor when its activity is a prose remark followed by a UUID", () => {
  const page = note(1, [key, iso, "(1 tool message skipped)", original].join("\t"));
  expect(conversationCheckpoints(new Map([[1, page]]), receipts)(key).cursor?.through).toBe(
    through,
  );
});

it("keeps the previous complete cursor when a partial run rolls over", () => {
  const base = `${key}\t${iso}\t${through + 5}\t${original}`;
  const notes = new Map([[1, note(1, base + "\n" + "x".repeat(10_000 - base.length - 1))]]);
  const nextThrough = through + 60_000;
  const before = through + 30_000;
  const planned = conversationCheckpoints(notes, receipts)(key);
  const partial = planned.write(nextThrough, undefined, nextReceipt, undefined, undefined, {
    partialBefore: before,
    resumeAfter: through,
  });
  expect(partial.title).toBe(title + " · Part 2");
  notes.set(2, note(2, partial.body));
  const resumed = conversationCheckpoints(notes, receipts)(key);
  expect(resumed.cursor).toMatchObject({
    through: nextThrough,
    partialBefore: before,
    resumeAfter: through,
  });
  const complete = resumed.write(nextThrough, nextThrough + 5, different);
  notes.set(2, note(2, complete.body));
  expect(complete.body).not.toContain("partial:");
  expect(conversationCheckpoints(notes, receipts)(key).cursor?.through).toBe(nextThrough);
  expect(notes.get(1)?.body.startsWith(base)).toBe(true);
});

it("settles a scoped completion rolled over from a nearly full partial page", () => {
  const marker = through + 5;
  const start = through - 60_000;
  const notes = new Map([[1, note(1, "x".repeat(9_892) + "\n")]]);
  const plan = () => conversationCheckpoints(notes, receipts)(key);
  const partial = plan().write(through, marker, original, undefined, undefined, {
    partialBefore: start - 1_000,
  });
  expect(partial.title).toBe(title);
  notes.set(1, note(1, partial.body));
  expect(plan().cursor?.partialBefore).toBe(start - 1_000);

  const complete = plan().write(through, marker, original, undefined, undefined, {
    coveredFrom: start,
  });
  expect(complete.title).toBe(note(2, "").title);
  notes.set(2, note(2, complete.body));
  expect(plan().cursor).toEqual({
    through,
    listedAt: marker,
    requestId: original,
    coveredFrom: start,
  });

  // The retired, wider root partial must not mask this fresh partial in Part 2.
  const newer = plan().write(through, marker, original, undefined, undefined, {
    partialBefore: start - 500,
  });
  expect(newer.title).toBe(note(2, "").title);
  notes.set(2, note(2, newer.body));
  expect(plan().cursor?.partialBefore).toBe(start - 500);
});

it("replaces the partial and the older writable cursor in its continuation", () => {
  const base = `${key}\t${iso}\t${through + 5}\t${original}`;
  const older = [key, new Date(through - 30_000).toISOString(), through - 29_995, unrelated].join(
    "\t",
  );
  const root = note(1, base + "\n" + "x".repeat(10_000 - base.length - 1));
  const notes = new Map([
    [1, root],
    [2, note(2, older + "\n" + otherRow + "\n")],
  ]);
  const nextThrough = through + 60_000;
  const before = through + 30_000;
  const plan = () => conversationCheckpoints(notes, receipts)(key);
  const partial = plan().write(nextThrough, undefined, nextReceipt, undefined, undefined, {
    partialBefore: before,
    resumeAfter: through,
  });
  expect(partial.title).toBe(note(2, "").title);
  expect(partial.body).toContain(older);
  notes.set(2, note(2, partial.body));
  expect(plan().cursor).toMatchObject({
    through: nextThrough,
    partialBefore: before,
    resumeAfter: through,
  });
  const complete = plan().write(nextThrough, nextThrough + 5, different);
  expect(complete.title).toBe(note(2, "").title);
  notes.set(2, note(2, complete.body));
  expect(plan().cursor).toEqual({
    through: nextThrough,
    listedAt: nextThrough + 5,
    requestId: different,
  });
  expect(complete.body.trimEnd().split("\n")).toEqual([
    [key, new Date(nextThrough).toISOString(), nextThrough + 5, different].join("\t"),
    otherRow,
  ]);
  expect(notes.get(1)).toBe(root);
});

it("retains scoped window identity when it publishes a refresh alongside a legacy row", () => {
  const since = through - 60_000;
  const decorated = `${key}:\t${iso}\t${through + 30}\t${original}\tsince:${since} truncated=2`;
  const scoped = {
    ...receipts,
    windowId: (name: string, boundary: number, start?: number) =>
      name === key && boundary === through && start === since ? original : different,
  };
  const notes = new Map([[1, note(1, decorated)]]);
  const check = () => conversationCheckpoints(notes, scoped)(key);
  const refreshed = check().write(through, through + 5, original, verified, 2, {
    coveredFrom: since,
  });
  expect(refreshed.body).toContain(decorated + "\n");
  notes.set(1, note(1, refreshed.body));
  expect(check().cursor).toEqual({
    through,
    requestId: original,
    coveredFrom: since,
    listedAt: through + 5,
    truncatedCount: 2,
  });
});

it("keeps distinct exact tab keys even when one ends with punctuation", () => {
  const punctuated = key + ".";
  const later = through + 10_000;
  const body = `${key}\t${iso}\n${punctuated}\t${new Date(later).toISOString()}\n`;
  const resolve = conversationCheckpoints(new Map([[1, note(1, body)]]), receipts);
  expect(resolve(key).cursor?.through).toBe(through);
  expect(resolve(punctuated).cursor?.through).toBe(later);
});

it.each([".", ":"])("keeps the cutoff for the only listed key ending in %s", (suffix) => {
  const full = key + suffix;
  const pages = new Map([[1, note(1, `- ${full} ${iso}\n`)]]);
  const resolve = conversationCheckpoints(pages, receipts, new Set([full]));
  expect(resolve(full).cursor?.through).toBe(through);
  expect(resolve(key).cursor).toBeUndefined();
  const updated = resolve(full).write(through + 1, through + 5, nextReceipt);
  expect(updated.body).not.toContain(`- ${full} `);
  expect(updated.body).toContain(`${full}\t`);
});

it.each(["inline", "continuation"])(
  "keeps the only listed punctuated key separate from a saved shorter key (%s)",
  (layout) => {
    const full = key + ".";
    const row = layout === "inline" ? `- ${full} ${iso}` : `- ${full}\nLast learned: ${iso}`;
    const shorter = `${key}\t${iso}`;
    const pages = new Map([[1, note(1, `${shorter}\n${row}\n`)]]);
    const resolve = conversationCheckpoints(pages, receipts, new Set([full]));
    expect(resolve(full).cursor?.through).toBe(through);
    expect(resolve(key).cursor?.through).toBe(through);
    const updated = resolve(full).write(through + 1, through + 5, nextReceipt);
    expect(updated.body).not.toContain(row);
    expect(updated.body.trimEnd().split("\n")).toEqual([
      shorter,
      [full, new Date(through + 1).toISOString(), through + 5, nextReceipt].join("\t"),
    ]);
  },
);

it.each(["inline", "continuation"])(
  "resolves a bare punctuated cutoff in Part 2 whether or not its shorter neighbor is listed (%s)",
  (layout) => {
    const full = key + ".";
    const newer = new Date(through + 10_000).toISOString();
    const shorter = `${key}\t${newer}\n`;
    const row = layout === "inline" ? `- ${full} ${iso}\n` : `- ${full}\nLast learned: ${iso}\n`;
    const pages = new Map([
      [1, note(1, shorter)],
      [2, note(2, row)],
    ]);
    const plan = conversationCheckpoints(pages, receipts, new Set([key, full]));
    expect(plan(key).cursor?.through).toBe(through + 10_000);
    expect(plan(full).cursor?.through).toBe(through);
    const finish = conversationCheckpoints(pages, receipts, new Set([full]));
    expect(finish(full).cursor).toEqual(plan(full).cursor);
    expect(finish(full).write(through + 1, through + 5, nextReceipt)).toEqual(
      plan(full).write(through + 1, through + 5, nextReceipt),
    );
  },
);

it("keeps a bare punctuated cutoff with its owner after it rolls into a new part", () => {
  const full = key + ".";
  const later = through + 10_000;
  const listed = new Set([key, full]);
  const root = note(1, `${key}\t${iso}\n`);
  const part = note(2, `- ${full} ${new Date(later).toISOString()}\n${"x".repeat(9950)}\n`);
  const pages = new Map([
    [1, root],
    [2, part],
  ]);
  const write = conversationCheckpoints(
    pages,
    receipts,
    listed,
  )(full).write(later + 1, later + 1, nextReceipt);
  expect(write.title).toBe(note(3, "").title);
  pages.set(3, note(3, write.body));
  const resolve = conversationCheckpoints(pages, receipts, listed);
  expect(resolve(key).cursor?.through).toBe(through);
  expect(resolve(full).cursor?.through).toBe(later + 1);
});

it("keeps rollover ownership when the shorter chat first appears without a checkpoint", () => {
  const full = key + ".";
  const root = note(1, `- ${full} ${iso}\n${"x".repeat(9950)}\n`);
  const pages = new Map([[1, root]]);
  const resolve = conversationCheckpoints(pages, receipts, new Set([full]));
  expect(resolve(full).cursor?.through).toBe(through);
  const rollover = resolve(full).write(through + 1, through + 2, nextReceipt);
  expect(rollover.title).toBe(note(2, "").title);
  pages.set(2, note(2, rollover.body));
  const listed = new Set([key, full]);
  const after = conversationCheckpoints(pages, receipts, listed);
  expect(after(key).cursor).toBeUndefined();
  expect(after(full).cursor?.through).toBe(through + 1);

  const update = after(full).write(through + 2, through + 3, different);
  pages.set(2, note(2, update.body));
  const reopened = conversationCheckpoints(pages, receipts, listed);
  expect(reopened(key).cursor).toBeUndefined();
  expect(reopened(full).cursor?.through).toBe(through + 2);
});

it("keeps a true Markdown delimiter beside a later exact punctuated publication", () => {
  const full = key + ".";
  const pages = new Map([
    [1, note(1, `${key}\t${new Date(through - 1).toISOString()}\n`)],
    [2, note(2, `- ${full} ${iso}\n`)],
    [3, note(3, `${full}\t${new Date(through + 1).toISOString()}\t\t${nextReceipt}\n`)],
  ]);
  const resolve = conversationCheckpoints(pages, receipts, new Set([key, full]));
  expect(resolve(key).cursor?.through).toBe(through);
  expect(resolve(full).cursor?.through).toBe(through + 1);
});

it("does not give a single bare cutoff to either of two equally plausible listed keys", () => {
  const full = key + ".";
  const pages = new Map([[1, note(1, `- ${full} ${iso}\n`)]]);
  const resolve = conversationCheckpoints(pages, receipts, new Set([key, full]));
  expect(() => resolve(key)).toThrow("ambiguous");
  expect(() => resolve(full)).toThrow("ambiguous");
});

it.each([1, 2])("keeps a Markdown-wrapped punctuation neighbor separate in part %s", (part) => {
  const punctuated = key + ".";
  const later = through + 10_000;
  const row = `\`${punctuated}\`\t${new Date(later).toISOString()}`;
  const base = `${key}\t${iso}\n`;
  const pages = new Map(
    part === 1
      ? [[1, note(1, base + row + "\n")]]
      : [
          [1, note(1, base)],
          [2, note(2, row + "\n")],
        ],
  );
  const resolve = conversationCheckpoints(pages, receipts);
  expect(resolve(key).cursor?.through).toBe(through);
  expect(resolve(punctuated).cursor?.through).toBe(later);
  const updated = resolve(key).write(through + 1, through + 5, nextReceipt);
  expect(updated.title).toBe(title);
  expect(updated.body.includes(row)).toBe(part === 1);
  pages.set(1, note(1, updated.body));
  const reopened = conversationCheckpoints(pages, receipts);
  expect(reopened(key).cursor?.through).toBe(through + 1);
  expect(reopened(punctuated).cursor?.through).toBe(later);
});

it.each([
  [":", " "],
  [".", " "],
  [":", "\t"],
  [".", "\t"],
  [":", "\n  through: "],
  [".", "\n  through: "],
])(
  "uses and replaces a newer bare %s separator with progress prefix %j in a numbered note",
  (separator, progressPrefix) => {
    const later = through + 10_000;
    const legacy = `- ${key}${separator}${progressPrefix}${new Date(later).toISOString()}`;
    const neighbor = `- \`${key}${separator}\` — ${new Date(later + 1).toISOString()}`;
    const pages = new Map([
      [1, note(1, `${key}\t${iso}\n`)],
      [2, note(2, legacy + "\n" + neighbor + "\n")],
    ]);
    const resolve = conversationCheckpoints(pages, receipts);
    expect(resolve(key).cursor?.through).toBe(later);
    expect(resolve(key + separator).cursor?.through).toBe(later + 1);
    const updated = resolve(key).write(later + 2, later + 3, nextReceipt);
    expect(updated.title).toBe(note(2, "").title);
    for (const line of legacy.split("\n")) {
      expect(updated.body.split("\n")).not.toContain(line);
    }
    expect(updated.body).toContain(neighbor);
    pages.set(2, note(2, updated.body));
    const reopened = conversationCheckpoints(pages, receipts);
    expect(reopened(key).cursor?.through).toBe(later + 2);
    expect(reopened(key + separator).cursor?.through).toBe(later + 1);
  },
);

it.each([
  { offsets: [1], covered: true },
  { offsets: [0, 1], covered: false },
  { offsets: [3], covered: false },
])("checks every timed skip against the active partial: $offsets", ({ offsets, covered }) => {
  const skips = offsets
    .map((offset) => `- ${key} — skipped\t${new Date(through + offset).toISOString()}`)
    .join("\n");
  const pages = new Map([
    [1, note(1, skips + "\n")],
    [
      2,
      note(2, `partial:${key}\t${new Date(through + 2).toISOString()}\t${through}\t${original}\n`),
    ],
  ]);
  const resolve = conversationCheckpoints(pages, receipts);
  if (!covered) {
    expect(() => resolve(key)).toThrow("is ambiguous");
    return;
  }
  expect(resolve(key).cursor).toMatchObject({ through: through + 2, partialBefore: through });
});

it("keeps a later Markdown skip on a punctuation-ending neighbor separate", () => {
  const punctuated = key + ".";
  const later = new Date(through + 10_000).toISOString();
  const skip = `- \`${punctuated}\` — skipped\n\nthrough: ${later}\n`;
  const pages = new Map([
    [1, note(1, `${key}\t${iso}\n`)],
    [2, note(2, skip)],
  ]);
  const resolve = conversationCheckpoints(pages, receipts);
  expect(resolve(key).cursor?.through).toBe(through);
  expect(() => resolve(punctuated)).toThrow("is ambiguous");
  expect(() => conversationCheckpoints(new Map([[2, note(2, skip)]]), receipts)(key)).toThrow(
    "is ambiguous",
  );
});

it.each([`- \`${key}\` — ${iso}`, `- \`${key}\`\nLast learned: ${iso}`])(
  "keeps the exact Markdown cursor %j ahead of a neighboring skip alias",
  (cursor) => {
    const punctuated = key + ".";
    const later = new Date(through + 10_000).toISOString();
    const skip = `- \`${punctuated}\` — skipped\n\nthrough: ${later}\n`;
    const pages = new Map([
      [1, note(1, cursor + "\n")],
      [2, note(2, skip)],
    ]);
    const resolve = conversationCheckpoints(pages, receipts);
    expect(resolve(key).cursor?.through).toBe(through);
    expect(() => resolve(punctuated)).toThrow("is ambiguous");
  },
);

it.each(["through", "Last learned"])(
  "keeps qualified %s progress on a wrapped skip found through its suffix alias",
  (label) => {
    const row = `- \`${key}:\` — skipped\n\n${label}: ${iso}\n`;
    const resolve = conversationCheckpoints(new Map([[1, note(1, row)]]), receipts);
    expect(() => resolve(key + ":")).toThrow("is ambiguous");
    expect(() => resolve(key)).toThrow("is ambiguous");
  },
);

it("retains a decorated suffix alias when it has no exact owner", () => {
  const row = `\`${key}.\`\t${iso}`;
  expect(conversationCheckpoints(new Map([[1, note(1, row)]]), receipts)(key).cursor?.through).toBe(
    through,
  );
});

it("owns a receiptless main tab row independently of its annotation", () => {
  const row = `main\t${iso}\tsee ${key}`;
  const resolve = conversationCheckpoints(new Map([[1, note(1, row + "\n")]]), receipts);
  expect(resolve("main").cursor?.through).toBe(through);
  expect(resolve(key).cursor).toBeUndefined();
});

it("reopens a published advance beside two immutable legacy boundaries", () => {
  const later = through + 10_000;
  const older = new Date(through - 10_000).toISOString();
  const saved = `\`${key}\`\t${iso}\t${through + 5}\t${original}`;
  const unproven = `\`${key}\`\t${older}`;
  const resolve = (body: string) =>
    conversationCheckpoints(new Map([[1, note(1, body)]]), {
      ...receipts,
      windowId: (name, boundary) =>
        name === key && boundary === later ? nextReceipt : receipts.windowId(name, boundary),
    })(key);
  const initial = resolve(`${saved}\n${unproven}\n`);
  expect(initial.cursor?.through).toBe(through);
  const advanced = initial.write(later, later + 1, nextReceipt);
  expect(advanced.body.split("\n").slice(0, 2)).toEqual([saved, unproven]);
  expect(resolve(advanced.body).cursor).toMatchObject({ through: later, requestId: nextReceipt });
});

it("does not use an older receipt to suppress two conflicting newer legacy boundaries", () => {
  const later = new Date(through + 10_000).toISOString();
  const newest = new Date(through + 20_000).toISOString();
  const body = `${key}\t${iso}\t${through + 1}\t${original}\n\`${key}\`\t${later}\n\`${key}\`\t${newest}\n`;
  const resolve = conversationCheckpoints(new Map([[1, note(1, body)]]), receipts);
  expect(() => resolve(key)).toThrow("is ambiguous");
});

it.each([":", "."])("resumes an exact partial beside a later skip for a %s neighbor", (suffix) => {
  const partialBefore = through - 1_000;
  const partial = ["partial:" + key, iso, partialBefore, original].join("\t");
  const later = new Date(through + 10_000).toISOString();
  const skip = "- `" + key + suffix + "` — skipped\n  through: " + later;
  const resolve = conversationCheckpoints(
    new Map([
      [1, note(1, partial)],
      [2, note(2, skip)],
    ]),
    receipts,
  );
  expect(resolve(key).cursor).toMatchObject({ through, partialBefore, requestId: original });
  expect(() => resolve(key + suffix)).toThrow("is ambiguous");
});

it.each([`${iso} (from archive)`, iso.slice(0, 10)])(
  "refuses a detached Last learned value with legacy formatting: %s",
  (value) => {
    const row = `- ${key} — skipped\n\nLast learned: ${value}`;
    const resolve = conversationCheckpoints(new Map([[1, note(1, row)]]), receipts);
    expect(() => resolve(key)).toThrow("is ambiguous");
  },
);

it.each([-60_000, 60_000])(
  "compares a labeled archived skip %i ms from the saved cursor",
  (offset) => {
    const saved = [key, iso, through + 1, original].join("\t");
    const archived = new Date(through + offset).toISOString();
    const notes = new Map([
      [
        1,
        note(
          1,
          saved + "\n- " + key + " — skipped\n\nLast learned: " + archived + " (from archive)\n",
        ),
      ],
    ]);
    const checkpoint = () => conversationCheckpoints(notes, receipts)(key);
    if (offset > 0) {
      expect(checkpoint).toThrow(/saved checkpoint.*ambiguous/u);
    } else {
      expect(checkpoint().cursor).toMatchObject({ through, requestId: original });
    }
  },
);

it("preserves exact publication metadata beside a metadata-free decorated copy", () => {
  const saved = [key, iso, through + 1, original, "truncated=2"].join("\t");
  const duplicate = ["`" + key + "`", iso, "", original].join("\t");
  const notes = new Map([[1, note(1, saved + "\n" + duplicate + "\n")]]);
  const checkpoint = () => conversationCheckpoints(notes, receipts)(key);
  expect(checkpoint().cursor).toEqual({
    through,
    requestId: original,
    listedAt: through + 1,
    truncatedCount: 2,
  });
  const result = checkpoint().write(
    through,
    through + 5,
    original,
    verified,
    checkpoint().cursor?.truncatedCount,
  );
  expect(result.body).toContain("truncated=2");
  expect(result.body).toContain(duplicate);
  notes.set(1, note(1, result.body));
  expect(checkpoint().cursor).toEqual({
    through,
    requestId: original,
    listedAt: through + 5,
    truncatedCount: 2,
  });
});

it("retains published truncation when an equal-cutoff numbered note supplies only a marker", () => {
  const saved = [key, iso, through + 1, original, "truncated=2"].join("\t");
  const duplicate = ["`" + key + "`", iso, "", original].join("\t");
  const markerOnly = [key, iso, through + 2].join("\t");
  const root = note(1, saved + "\n" + duplicate + "\n");
  const notes = new Map([
    [1, root],
    [2, note(2, markerOnly + "\n")],
  ]);
  const checkpoint = () => conversationCheckpoints(notes, receipts)(key);
  expect(checkpoint().cursor).toEqual({
    through,
    requestId: original,
    listedAt: through + 2,
    truncatedCount: 2,
  });
  const result = checkpoint().write(
    through,
    through + 5,
    original,
    verified,
    checkpoint().cursor?.truncatedCount,
  );
  expect(result.title).toBe(note(2, "").title);
  expect(result.body).toContain("truncated=2");
  notes.set(2, note(2, result.body));
  expect(checkpoint().cursor).toEqual({
    through,
    requestId: original,
    listedAt: through + 5,
    truncatedCount: 2,
  });
});

it("refuses an archived through value later than the exact checkpoint", () => {
  const saved = [key, iso, through, original].join("\t");
  const later = new Date(through + 60_000).toISOString();
  const notes = new Map([
    [1, note(1, saved + "\n- " + key + " — skipped\n\nthrough: " + later + " (from archive)\n")],
  ]);
  expect(() => conversationCheckpoints(notes, receipts)(key)).toThrow(
    /saved checkpoint.*ambiguous/u,
  );
});

it.each(["later part", "same note with truncation"])(
  "retains listing activity beside a markerless decorated copy in %s",
  (layout) => {
    const saved = [key, iso, through + 1, original, "truncated=2"].join("\t");
    const duplicate = [
      "`" + key + "`",
      iso,
      "",
      original,
      ...(layout === "later part" ? [] : ["truncated=2"]),
    ].join("\t");
    const notes =
      layout === "later part"
        ? new Map([
            [1, note(1, saved)],
            [2, note(2, duplicate)],
          ])
        : new Map([[1, note(1, saved + "\n" + duplicate)]]);
    expect(conversationCheckpoints(notes, receipts)(key).cursor).toEqual({
      through,
      requestId: original,
      listedAt: through + 1,
      truncatedCount: 2,
    });
  },
);

it("uses the cutoff but never returns an unrelated receipt from a decorated row", () => {
  const row = ["`" + key + "`", iso, "", different].join("\t");
  const saved = conversationCheckpoints(new Map([[1, note(1, row)]]), {
    ...receipts,
    windowId: (name, boundary) =>
      name === "agent:main:another-chat" ? different : receipts.windowId(key, boundary),
  })(key);
  expect(saved.cursor?.through).toBe(through);
  expect(saved.coveredRequestId).toBeUndefined();
});

it.each([
  { proved: false, layout: "same note" },
  { proved: true, layout: "same note" },
  { proved: false, layout: "copy in root" },
  { proved: true, layout: "copy in root" },
  { proved: false, layout: "copy in Part 2" },
  { proved: true, layout: "copy in Part 2" },
])(
  "retains date scope unless an equal-cutoff decorated copy proves wider coverage ($layout, proved=$proved)",
  ({ proved, layout }) => {
    const coveredFrom = through - 30 * 86_400_000;
    const saved = [key, iso, through + 20, original, "since:" + coveredFrom].join("\t");
    const copy = [`\`${key}\``, iso, "", proved ? different : ""].join("\t");
    const notes =
      layout === "same note"
        ? new Map([[1, note(1, saved + "\n" + copy)]])
        : new Map([
            [1, note(1, layout === "copy in root" ? copy : saved)],
            [2, note(2, layout === "copy in root" ? saved : copy)],
          ]);
    const checkpoint = conversationCheckpoints(notes, {
      ...receipts,
      windowId: (name, _boundary, lower) =>
        name !== key ? unrelated : lower === coveredFrom ? original : different,
    })(key);
    expect(checkpoint.cursor).toEqual({
      through,
      ...(proved ? {} : { coveredFrom }),
      requestId: proved ? different : original,
      listedAt: proved ? undefined : through + 20,
      truncatedCount: undefined,
    });
  },
);

it("keeps a published Part 2 scope beside an equal-cutoff plain root row", () => {
  const coveredFrom = through - 30 * 86_400_000;
  const saved = [key, iso, through + 20, original, "since:" + coveredFrom].join("\t");
  const notes = new Map([
    [1, note(1, [key, iso].join("\t"))],
    [2, note(2, saved)],
  ]);
  const checkpoint = conversationCheckpoints(notes, {
    ...receipts,
    windowId: (_name, _boundary, since) => (since === coveredFrom ? original : different),
  })(key);
  expect(checkpoint.cursor).toMatchObject({ through, coveredFrom, requestId: original });
});

it.each([
  "skipped (history unavailable)",
  "failed: history unavailable",
  "failed:history unavailable",
  "unread — history unavailable",
])("does not credit a decorated legacy tab row marked %s", (status) => {
  const row = [`\`${key}\``, iso, status].join("\t");
  expect(() => conversationCheckpoints(new Map([[1, note(1, row)]]), receipts)(key)).toThrow(
    "ambiguous",
  );
});

it("keeps a receiptless global checkpoint with its owner when its remark names another chat", () => {
  const earlier = through - 60_000;
  const rows = [
    ["global", iso, `see ${key}`].join("\t"),
    [key, new Date(earlier).toISOString()].join("\t"),
  ];
  const resolve = conversationCheckpoints(new Map([[1, note(1, rows.join("\n"))]]), receipts);
  expect([resolve("global").cursor?.through, resolve(key).cursor?.through]).toEqual([
    through,
    earlier,
  ]);
});

it("keeps both exact tab cutoffs when a decorated row mentions the other chat", () => {
  const other = "agent:main:another-chat";
  const body = [
    [`\`${key}\``, iso, `see ${other}`].join("\t"),
    [key, new Date(through + 1).toISOString()].join("\t"),
    [other, new Date(through - 1).toISOString()].join("\t"),
  ].join("\n");
  const resolve = conversationCheckpoints(new Map([[1, note(1, body)]]), receipts);
  expect([resolve(key).cursor?.through, resolve(other).cursor?.through]).toEqual([
    through + 1,
    through - 1,
  ]);
});

it.each(["global", "main"])(
  "keeps a backtick-wrapped %s tab row attached to its own key",
  (owner) => {
    const other = "agent:main:another-chat";
    const body = [
      ["`" + owner + "`", iso, `see ${other}`].join("\t"),
      [other, new Date(through - 1000).toISOString()].join("\t"),
    ].join("\n");
    const resolve = conversationCheckpoints(new Map([[1, note(1, body)]]), receipts);
    expect(resolve(other).cursor?.through).toBe(through - 1000);
    expect(resolve(owner).cursor?.through).toBe(through);
  },
);

it("refuses qualified skip progress even when its trailing remark names another chat", () => {
  const body = `- ${key} — skipped: history unavailable\n\nLast learned: ${iso} (before switching to agent:main:another-chat)`;
  expect(() => conversationCheckpoints(new Map([[1, note(1, body)]]), receipts)(key)).toThrow(
    "ambiguous",
  );
});

it("still refuses a tab row with two chat keys in the first field", () => {
  const other = "agent:main:another-chat";
  const row = `\`${key}\` and \`${other}\`\t${iso}`;
  const resolve = conversationCheckpoints(new Map([[1, note(1, row)]]), receipts);
  expect(() => resolve(key)).toThrow("ambiguous");
  expect(() => resolve(other)).toThrow("ambiguous");
});

it("keeps a saved cursor when the skip reason only mentions an availability date", () => {
  const later = new Date(through + 10_000).toISOString();
  const body = `${key}\t${iso}\n- ${key} — skipped: export unavailable until ${later}`;
  expect(
    conversationCheckpoints(new Map([[1, note(1, body)]]), receipts)(key).cursor?.through,
  ).toBe(through);
});

it.each(["export unavailable until DATE", "export unavailable (retry after DATE)"])(
  "ignores an availability date in a parenthesized skip reason: %s",
  (reason) => {
    const later = new Date(through + 10_000).toISOString();
    const body = `${key}\t${iso}\n- ${key} — skipped (${reason.replace("DATE", later)})`;
    expect(
      conversationCheckpoints(new Map([[1, note(1, body)]]), receipts)(key).cursor?.through,
    ).toBe(through);
    expect(() =>
      conversationCheckpoints(
        new Map([[1, note(1, body + `\n\nLast learned: ${later}`)]]),
        receipts,
      )(key),
    ).toThrow("ambiguous");
  },
);

it("separates a nested skip reason from same-line labeled progress", () => {
  const later = new Date(through + 10_000).toISOString();
  const body = `${key}\t${iso}\n- ${key} — skipped (export unavailable (retry after ${later})) Last learned: `;
  const resolve = (date: string) =>
    conversationCheckpoints(new Map([[1, note(1, body + date)]]), receipts)(key);
  expect(resolve(iso).cursor?.through).toBe(through);
  expect(() => resolve(later)).toThrow("ambiguous");
});

it.each(["global", "`global`"])(
  "separates a nested skip reason from progress for %s",
  (display) => {
    const later = new Date(through + 10_000).toISOString();
    const body = `global\t${iso}\n- ${display} — skipped (export unavailable (retry after ${later})) Last learned: `;
    const resolve = (date: string) =>
      conversationCheckpoints(
        new Map([[1, note(1, body + date)]]),
        receipts,
        new Set(["global"]),
      )("global");
    expect(resolve(iso).cursor?.through).toBe(through);
    expect(() => resolve(later)).toThrow("ambiguous");
  },
);

it("refuses a qualified last-learned continuation after a skip with an inline reason", () => {
  const body = `- ${key} — skipped: history unavailable\n\nLast learned: ${iso} (from archive)`;
  expect(() => conversationCheckpoints(new Map([[1, note(1, body)]]), receipts)(key)).toThrow(
    "ambiguous",
  );
});

it("uses the root cutoff beside an unresolved skip in Part 2, but refuses the skip alone", () => {
  const skip = note(2, `- ${key} — skipped\n\nLast learned: 2027-01-15 08:00:00 (local time)`);
  const root = note(1, `${key}\t${iso}`);
  const resolve = conversationCheckpoints(
    new Map([
      [1, root],
      [2, skip],
    ]),
    receipts,
  );
  expect(resolve(key).cursor?.through).toBe(through);
  expect(() => conversationCheckpoints(new Map([[2, skip]]), receipts)(key)).toThrow("ambiguous");
});

it("keeps a completed decorated tab row with a skip mentioned in a remark", () => {
  const row = [`\`${key}\``, iso, "(1 tool message skipped)"].join("\t");
  expect(conversationCheckpoints(new Map([[1, note(1, row)]]), receipts)(key).cursor?.through).toBe(
    through,
  );
});

it("does not use a foreign decorated receipt's marker beside the owning checkpoint", () => {
  const saved = [key, iso, through + 20, original].join("\t");
  const copy = [`\`${key}\``, iso, through, different].join("\t");
  const notes = new Map([[1, note(1, saved + "\n" + copy)]]);
  const checkpoint = conversationCheckpoints(notes, {
    ...receipts,
    windowId: (name) =>
      name === key ? original : name === "agent:main:another-chat" ? different : unrelated,
  })(key);
  expect(checkpoint.cursor).toMatchObject({
    through,
    requestId: original,
    listedAt: through + 20,
  });
});
