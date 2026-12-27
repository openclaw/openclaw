import { expect, it } from "vitest";
import { cropExcerpt, findExcerptMatches } from "./command-palette-excerpt.ts";

const filler = "filler ".repeat(30);

it.each([
  ["a late word", `${filler}restic nightly backup`, "restic", "restic nightly backup"],
  ["the start of the last word", `${filler}communication settings`, "communi", "communication"],
  ["an accent", `${filler}meet at the cafe later`, "café", "cafe later"],
  ["a decomposed accent", `${filler}Mu\u0308nchen travel guide`, "München", "Mu\u0308nchen"],
  ["Greek final sigma", `${filler}περίοδος ος`, "οσ", "ος"],
  ["Japanese words around a slash", `${filler}東京 / 大阪の旅`, "東京-大阪", "東京 / 大阪"],
  ["text inside a Japanese run", `${filler}前置き日本語テスト完了`, "テスト", "テスト完了"],
  [
    "words joined by a symbol",
    `${filler}research and development`,
    "research & development 🚀",
    "research and development",
  ],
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
  const excerpt = cropExcerpt([{ text }], query);
  expect(excerpt?.missing).toBe(0);
  expect(excerpt?.text).toMatch(/^… /u);
  expect(excerpt?.text.indexOf(expected)).toBeGreaterThan(0);
  expect(excerpt?.text.indexOf(expected)).toBeLessThanOrEqual(26);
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
  [
    "a whole word after the same word joined by a plus sign",
    `Rotation pre+telemetrized. ${filler}rotation of the nightly and weekly telemetrized backups`,
    "rotation telemetrizde",
    "rotation … telemetrized backups",
  ],
  [
    "partial words around a long setting value",
    `${filler}MODE=${"x".repeat(180)} before the backup runs`,
    "mod backu",
    "backup runs",
  ],
  [
    "a long word that starts with a combined accent",
    `${filler}ἄνθρωπος=${"x".repeat(180)} backup`,
    "ἄνθρ backup",
    "ἄνθρ",
  ],
  [
    "a long word in separate Korean letters",
    `${filler}${"한국어판".normalize("NFD")}=${"x".repeat(180)} backup`,
    "한국어 backup",
    `${"한국어판".normalize("NFD")} …`,
  ],
])("finds %s only for recovered hits", (_name, text, query, expected) => {
  expect(cropExcerpt([{ text }], query, true)?.text).toContain(expected);
  expect(cropExcerpt([{ text }], query)?.missing).toBe(1);
});

it.each([
  [
    "a long gap",
    `${filler}restic ${"checklist ".repeat(18)}backup`,
    "restic backup",
    "restic … backup",
  ],
  [
    "a gap after a decomposed accent",
    `${filler}Mu\u0308nchen ${"notes ".repeat(9)}rail`,
    "München rail",
    "Mu\u0308nchen … rail",
  ],
  [
    "a gap after a decomposed accent in a long word",
    `${filler}Mu\u0308nchen${"x".repeat(80)} rail`,
    "rail München",
    "Mu\u0308nchen … rail",
  ],
  [
    "a gap after the start of a word",
    `${filler}communication ${"notes ".repeat(9)}settings`,
    "settings communi",
    "communication … settings",
  ],
  [
    "punctuation inside a hyphenated term",
    `${filler}restic${".".repeat(180)}photos`,
    "restic-photos",
    "restic … photos",
  ],
  ["wide letters", `red ${"W".repeat(85)} blue`, "red blue", "red … blue"],
  [
    "Japanese words",
    `${filler}青森県${"完了".repeat(40)}北海道の旅`,
    "青森 北海道",
    "青森 … 北海道の旅",
  ],
])("shortens %s between matched words", (_name, text, query, expected) => {
  const excerpt = cropExcerpt([{ text }], query);
  expect(excerpt?.missing).toBe(0);
  expect(excerpt?.text).toContain(expected);
  expect(excerpt!.text.length).toBeLessThanOrEqual(40);
});

it.each([
  ["words", `restic protects our photos. ${filler}restic photos`, "restic photos", 2],
  ["Japanese text", `前置き青森県完了 ${filler}青森`, "青森", 2],
])("reports the opening match and the later one for %s", (_name, text, query, count) => {
  const { missing, matches } = findExcerptMatches([{ text }], query);
  expect(missing).toBe(0);
  expect(matches.length).toBeGreaterThanOrEqual(count);
  expect(matches[0]!.end).toBeLessThan(30);
  expect(matches.at(-1)!.end).toBe(text.length);
});

it.each([
  ["at the end of the text", "photos near restic…"],
  ["inside an address", "photos (https://example.com/restic…)"],
])("checks the whole word when it is cut off %s", (_name, text) => {
  const segments = [{ text, cutWord: "tools" }];
  expect(findExcerptMatches(segments, "restic photos").missing).toBe(1);
  const { missing, matches } = findExcerptMatches(segments, "photos restic");
  expect(missing).toBe(0);
  expect(matches[0]?.parts.map(({ start, end }) => text.slice(start, end))).toEqual([
    "photos",
    "restic",
  ]);
});

it("never joins words from the message and an added address", () => {
  const segments = [
    { text: `docker compose ${filler}backup-docker is ready for the nightly backup` },
    { text: " … docker (https://example.com/red)" },
  ];
  const query = "docker-compose backup-docker red";
  const excerpt = cropExcerpt(segments, query)!;
  expect(excerpt.missing).toBe(0);
  expect(excerpt.text).toBe("docker compose … backup-docker … red)");
  expect(findExcerptMatches([segments[0]!], query).missing).toBe(1);
});

it("reports where the match is in the shorter text", () => {
  const { text, matches } = cropExcerpt(
    [{ text: `${filler}restic ${"checklist ".repeat(18)}photos restic index` }],
    "photos restic",
  )!;
  expect(matches.map(({ start, end }) => text.slice(start, end))).toEqual(["photos restic"]);
});

it("keeps an address short before the match", () => {
  const text = `${filler}(https://example.com/restic.png)`;
  expect(cropExcerpt([{ text }], "restic")?.text).toBe("…example.com/restic.png)");
});

it("drops the text before the match when no context is asked for", () => {
  const text = `${filler}restic backup checklist photos`;
  expect(cropExcerpt([{ text }], "restic photos", false, 0)?.text).toBe("restic … photos");
});

it("shows every found word when another one is missing", () => {
  const text = `Notes about restic first. ${filler}Then photos are pruned.`;
  expect(cropExcerpt([{ text }], "restic photos grafana")?.text).toBe(
    "Notes about restic … photos are pruned.",
  );
});

it("shortens small gaps when the matched words fill the excerpt", () => {
  const [first, second] = ["a".repeat(64), "b".repeat(64)];
  const text = `backup restic snapshot ${first} replaced ${second}`;
  expect(cropExcerpt([{ text }], `backup restic snapshot ${first} ${second}`)?.text).toBe(
    `backup restic snapshot ${first} … ${second}`,
  );
});

it("keeps a term of many short words together", () => {
  const path = Array.from({ length: 30 }, (_, index) => `w${index}`).join("/");
  expect(cropExcerpt([{ text: `${filler}${path} is new` }], path)?.text).toContain(path);
});

it("counts a repeated search word once", () => {
  const { matches } = findExcerptMatches([{ text: "a ".repeat(48) }], "a ".repeat(257));
  expect(matches).toHaveLength(48);
  expect(findExcerptMatches([{ text: "Statuses reported" }], "status status").matches).toEqual([]);
});

it("measures only the typed part of a very long word", () => {
  const { matches } = findExcerptMatches([{ text: `see request${"a".repeat(80)}` }], "req");
  expect(matches).toMatchObject([{ start: 4, end: 7 }]);
});

it.each([
  [159, "at the end", "", `…${"a".repeat(159)}`],
  [159, "before more text", " and more", `${"a".repeat(159)}…`],
  [160, "at the end", "", "a".repeat(160)],
  [160, "before more text", " and more", "a".repeat(160)],
])("keeps a %i-character match whole %s", (length, _name, after, expected) => {
  const id = "a".repeat(length);
  expect(cropExcerpt([{ text: `an earlier note ${id}${after}` }], id)?.text).toBe(expected);
});

it("keeps matched words whole when they need more than 160 characters", () => {
  const words = `${"i".repeat(80)} ${"l".repeat(80)}`;
  expect(cropExcerpt([{ text: `${"notes ".repeat(30)}${words} after` }], words)?.text).toBe(words);
});

it("never splits an emoji at either end", () => {
  const text = cropExcerpt(
    [{ text: `${"😀".repeat(100)}!restic!${"🚀".repeat(100)}` }],
    "restic",
  )!.text;
  expect(text).toContain("restic");
  expect(text.isWellFormed()).toBe(true);
  expect(text.length).toBeLessThanOrEqual(160);
});

it.each(["", "   ", "---", "absent", "a".repeat(5000)])("has no excerpt for %j", (query) => {
  expect(cropExcerpt([{ text: "restic nightly backup" }], query)).toBeNull();
});
