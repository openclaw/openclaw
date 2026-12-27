import { expect, it } from "vitest";
import { cropExcerpt, findExcerptMatches } from "./command-palette-excerpt.ts";

const filler = "filler ".repeat(30);

it.each([
  ["a late word", `${filler}restic nightly backup`, "restic", "restic nightly backup"],
  ["the start of the last word", `${filler}communication settings`, "communi", "communication"],
  ["an accent", `${filler}meet at the cafe later`, "café", "cafe later"],
  ["a decomposed accent", `${filler}Mu\u0308nchen travel guide`, "München", "Mu\u0308nchen"],
  ["Greek final sigma", `${filler}περίοδος ος`, "οσ", "ος"],
  ["text inside a Japanese run", `${filler}前置き日本語テスト完了`, "テスト", "テスト完了"],
  [
    "the words closest together",
    `Photos index. ${filler}restic protects photos`,
    "restic photos",
    "restic protects photos",
  ],
  [
    "a hyphenated term in order",
    `Docker logs compose the report. ${filler}docker-compose writes logs`,
    "docker-compose logs",
    "docker-compose writes logs",
  ],
  [
    "Latin and Japanese terms together",
    `Backup plan. ${filler}backup 前置き青森県`,
    "backup 青森",
    "backup 前置き青森県",
  ],
])("starts the excerpt near %s", (_name, text, query, expected) => {
  const excerpt = cropExcerpt(text, query);
  expect(excerpt?.complete).toBe(true);
  expect(excerpt?.text).toMatch(/^… /u);
  expect(excerpt?.text.indexOf(expected)).toBeGreaterThan(0);
  expect(excerpt?.text.indexOf(expected)).toBeLessThanOrEqual(22);
});

it.each([
  [
    "a typo after a common word",
    `Backup schedule. ${filler}telemetrized backup checks`,
    "backup telemetrizde",
    "telemetrized backup checks",
  ],
  [
    "partial words",
    `Court fees earlier. ${filler}courtyard deposit due`,
    "courty dep",
    "courtyard deposit due",
  ],
])("finds %s only for recovered hits", (_name, text, query, expected) => {
  expect(cropExcerpt(text, query, true)?.text).toContain(expected);
  expect(cropExcerpt(text, query)?.complete).toBe(false);
});

it("reports every place where the whole search matches", () => {
  const text = `restic protects our photos. ${filler}restic photos`;
  const { complete, ranges } = findExcerptMatches(text, "restic photos");
  expect(complete).toBe(true);
  expect(ranges.map(({ start, end }) => text.slice(start, end))).toContain(
    "restic protects our photos",
  );
  expect(ranges.map(({ start, end }) => text.slice(start, end))).toContain("restic photos");
});

it("measures only the typed part of a longer word", () => {
  const { ranges } = findExcerptMatches(`see request_${"a".repeat(80)}`, "req");
  expect(ranges).toEqual([{ start: 4, end: 7 }]);
});

it.each([
  ["at the end", "", `…${"a".repeat(159)}`],
  ["before more text", " and more", `${"a".repeat(159)}…`],
])("keeps a 159-character match whole %s", (_name, after, expected) => {
  const id = "a".repeat(159);
  expect(cropExcerpt(`an earlier note ${id}${after}`, id)?.text).toBe(expected);
});

it("never splits an emoji at either end", () => {
  const text = cropExcerpt(`${"😀".repeat(100)}!restic!${"🚀".repeat(100)}`, "restic")!.text;
  expect(text).toContain("restic");
  expect(text.isWellFormed()).toBe(true);
  expect(text.length).toBeLessThanOrEqual(160);
});

it.each(["", "   ", "---", "absent", "a".repeat(5000)])("has no excerpt for %j", (query) => {
  expect(cropExcerpt("restic nightly backup", query)).toBeNull();
});
