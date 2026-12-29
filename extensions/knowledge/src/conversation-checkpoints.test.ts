import { expect, it } from "vitest";
import { conversationCheckpoints } from "./conversation-checkpoints.js";

const key = "agent:main:sample";
const through = 1_800_000_000_000;
const iso = new Date(through).toISOString();
const other = `${key}:child\t${iso}\t${through + 1}\tother`;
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
    name === key && boundary === through ? "original" : "different",
  confirmsRefresh: (refresh: string, request: string, marker: number) =>
    refresh === "verified" && request === "original" && marker === through + 5,
};

it.each(["", ":", ".", " —"])(
  "rolls over the exact key with separator %j without touching its neighbor",
  (separator) => {
    for (const delta of [-1000, 0]) {
      for (const size of [0, 10_000, 23_000]) {
        const old = new Date(through + delta).toISOString();
        const tail = note(2, [other, `- ${key}${separator} ${old}`, "x".repeat(size)].join("\n"));
        const root = note(1, `${key}\t${iso}\t\toriginal\n${"x".repeat(23_000)}`);
        const pages = new Map([
          [1, root],
          [2, tail],
        ]);
        const saved = conversationCheckpoints(pages, receipts)(key);
        expect(saved.cursor).toMatchObject({ through, requestId: "original" });
        const result = saved.write(through + 1000, through + 2000, "different");
        const dest = size ? 3 : 2;
        expect(result.title).toBe(note(dest, "").title);
        pages.set(dest, note(dest, result.body));
        expect(pages.get(2)!.body.split("\n")[0]).toBe(other);
        const next = conversationCheckpoints(pages, receipts);
        expect(next(key).cursor).toEqual({
          through: through + 1000,
          listedAt: through + 2000,
          requestId: "different",
        });
        expect(next(key + ":child").cursor?.through).toBe(through);
      }
    }
  },
);

it("does not borrow a cursor from a neighboring structured key", () => {
  const neighbor = key + ".";
  const page = note(1, [neighbor, iso, through + 5, "receipt"].join("\t"));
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
  ["`KEY`", "", "original"],
])("reads the legacy tab row %s / %s / %s without replacing it", (label, activity, receipt) => {
  const row = [label.replace("KEY", key), iso, activity.replace("KEY", key), receipt].join("\t");
  const pages = new Map([[1, note(1, row + "\n")]]);
  const saved = conversationCheckpoints(pages, receipts)(key);
  expect(saved.cursor).toEqual({ through, requestId: receipt || undefined, listedAt: undefined });
  const result = saved.write(through + 1, through + 5, "next");
  expect(result.body.split("\n")[0]).toBe(row);
  pages.set(1, note(1, result.body));
  expect(conversationCheckpoints(pages, receipts)(key).cursor?.through).toBe(through + 1);
});

it.each([
  [key + ".", "", "unrelated"],
  [key + ":child", key, ""],
])(
  "does not use a neighboring row's receipt or remark as evidence for another key",
  (label, activity, receipt) => {
    const page = note(1, [label, iso, activity, receipt].join("\t"));
    expect(conversationCheckpoints(new Map([[1, page]]), receipts)(key).cursor).toBeUndefined();
  },
);

it("uses a verified observation only for its own window and marker, regardless of part order", () => {
  for (const [id, marker, refresh, verified] of [
    ["original", 5, "verified", true],
    ["original", 6, "verified", false],
    ["unrelated", 5, "verified", false],
    ["original", 5, "unpublished", false],
  ] as const) {
    const legacy = `${key}\t${iso}\t${through + 20}\toriginal`;
    const observation = [key, iso, through + marker, id, refresh].join("\t");
    for (const [root, tail, fallback] of [
      [legacy, observation, marker],
      [observation, legacy, 20],
    ] as const) {
      const pages = new Map([
        [2, note(2, tail)],
        [1, note(1, root)],
      ]);
      expect(conversationCheckpoints(pages, receipts)(key).cursor).toEqual({
        through,
        listedAt: through + (verified ? 5 : fallback),
        requestId: "original",
      });
    }
  }
});

it.each(["  through: ", "through:\t", "through: ", "- through: ", "    cursor = "])(
  "reads the entire skip entry up to the next chat (%j)",
  (field) => {
    const skip = `- ${key} — skipped\n  reason: empty\n\n  details: unavailable\n\n`;
    const resolve = (body: string) =>
      conversationCheckpoints(new Map([[1, note(1, skip + body + "\n" + other)]]), receipts)(key);
    expect(() => resolve(field + iso)).toThrow("is ambiguous");
    expect(resolve("").cursor).toBeUndefined();
    expect(resolve(field + iso + "\n" + key + "\t" + iso).cursor?.through).toBe(through);
    expect(() =>
      resolve(field + iso + "\n" + key + "\t" + new Date(through - 1).toISOString()),
    ).toThrow("is ambiguous");
  },
);
