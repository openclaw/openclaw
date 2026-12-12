import { expect, it } from "vitest";
import {
  CaptionNode,
  captionBlock,
  captionRegion,
  createCaptionPage,
  onlyLine,
  onlySourcedLine,
} from "./google-meet-captions.test-support.js";
import { GOOGLE_MEET_TRANSCRIPT_MAX_LINES as maxLines } from "./types.js";

const words = "Please share the recap";
const extended = `${words} after review`;
const caption = (text = words, marker?: string) =>
  new CaptionNode(`Alice\n${text}`, marker === undefined ? {} : { "data-is-self": marker });
type Page = ReturnType<typeof createCaptionPage>;
const pending = (page: Page) => onlySourcedLine(page.read().pendingLines);
const lines = (page: Page) => page.read().lines;
function settle(page: Page) {
  page.show([]);
  page.settle();
}
function revise(page: Page, row: CaptionNode, text: string, rows = [row]) {
  row.textContent = `Alice\n${text}`;
  page.show(rows);
}
function historical(page: Page, text: string) {
  const line = onlyLine(page.read().pendingLines);
  expect([line.text, line.source]).toEqual([text, undefined]);
  return line;
}
const origin = (marker?: string) => ({ speaker: "Alice", self: marker ? "other" : "unknown" });
async function observe(row = caption()) {
  const page = createCaptionPage([row]);
  await page.poll();
  return { row, page, first: pending(page) };
}

it("keeps recognition corrections in one pending turn until it completes", async () => {
  const { row, page, first } = await observe(caption("we need fifteen volunteers"));
  for (const text of [
    "We need fifteen volunteers.",
    "We need fifty volunteers.",
    "We need about fifty volunteers.",
    "We need fifty volunteers.",
    "We need fifty volunteers. Please sign up.",
  ]) {
    page.advance(100);
    revise(page, row, text);
    expect(lines(page)).toEqual([]);
    expect(pending(page)).toMatchObject({
      text,
      source: { id: first.source.id, finalized: false },
    });
  }
  page.show([new CaptionNode("Bob\nI can help")]);
  expect(lines(page).map((line) => [line.speaker, line.text, line.source?.finalized])).toEqual([
    ["Alice", "We need fifty volunteers. Please sign up.", true],
  ]);
  expect(page.read(true).lines.map((line) => line.speaker)).toEqual(["Alice", "Bob"]);
  row.textContent = "Alice\ngo go go";
  page.show([row]);
  revise(page, row, "go ask Bob");
  const lastTurns = page.read(true).lines.slice(-2);
  expect(lastTurns.map((line) => line.text)).toEqual(["go go go", "go ask Bob"]);
});

it("omits speakerless Meet notices while preserving participants saying those words", async () => {
  const notices = [
    "Bob joined",
    "Bob has left the meeting.",
    "Live captions are on.",
    "Your microphone is muted",
    "Jump to bottom",
  ];
  const page = createCaptionPage(notices.map((text) => new CaptionNode(text)));
  await page.poll();
  expect(page.read(true).lines).toEqual([]);
  for (const text of notices) {
    page.show([caption(text)]);
    expect(onlyLine(page.read(true).lines.slice(-1))).toMatchObject({ speaker: "Alice", text });
  }
});

it.each([
  ["Actually, wait for approval", undefined, undefined, false],
  [extended, undefined, undefined, true],
  [extended, undefined, "false", false],
  [words, "false", undefined, false],
] as const)("rejects replay authority: %s", async (text, before, after, reuse) => {
  const { row, page, first } = await observe(caption(words, before));
  const changed = text !== words;
  await page.poll();
  expect(pending(page)).toEqual(first);
  revise(page, row, text);
  if (!text.startsWith(words)) {
    const retired = onlyLine(lines(page));
    expect(retired).toMatchObject({ text: words, provenance: first.provenance });
    expect(retired.source).toBeUndefined();
  }
  const corrected = pending(page);
  expect(corrected.text).toBe(text);
  expect(corrected.provenance).toMatchObject(origin(before));
  expect(corrected.provenance?.observationId === first.provenance?.observationId).toBe(!changed);
  settle(page);
  const committed = lines(page);
  expect(committed).toHaveLength(text.startsWith(words) ? 1 : 2);
  const last = committed.at(-1);
  expect(last?.provenance).toEqual(corrected.provenance);
  const finalRevision = changed ? "3" : "2";
  expect(last?.source).toEqual({ ...first.source, revision: finalRevision, finalized: true });
  page.advance(5_000);
  row.textContent = `Alice\n${words}`;
  page.show([reuse ? row : caption(words, after)]);
  await page.poll();
  expect(lines(page)).toEqual(committed);
  const replay = historical(page, words);
  expect(replay.provenance).toMatchObject(origin(after));
  expect(replay.provenance?.observationId).not.toBe(first.provenance?.observationId);
  expect(page.read(true).lines).toEqual([...committed, replay]);
});

it("retires stale duplicates without advancing their shared source", async () => {
  const row = caption();
  const stale = caption();
  const page = createCaptionPage([row, stale]);
  await page.poll();
  const source = onlySourcedLine(page.read().pendingLines.slice(0, 1)).source;
  revise(page, row, extended, [row, stale]);
  // Expire cross-node matching so the survivor keeps its stale lifecycle.
  page.advance(2_000);
  page.show([stale]);
  const committed = onlySourcedLine(lines(page));
  expect(committed).toMatchObject({
    text: extended,
    source: { ...source, revision: "3", finalized: true },
  });
  const replay = historical(page, words);
  settle(page);
  expect(lines(page)).toEqual([committed, replay]);
});

it("preserves old identities at capacity without granting authority to new captions", async () => {
  const texts = Array.from({ length: maxLines + 1 }, (_, i) => `Caption ${i}`);
  const page = createCaptionPage(texts.map((text) => caption(text)));
  await page.poll();
  const visible = page.read().pendingLines;
  const ids = visible.slice(0, maxLines).map((line) => line.source?.id);
  expect([new Set(ids).size, ids.includes(undefined)]).toEqual([maxLines, false]);
  expect(visible.at(-1)?.source).toBeUndefined();
  const first = onlySourcedLine(visible.slice(0, 1));
  const committed = page.read(true);
  expect(committed.lines.map((line) => line.text)).toEqual(texts.slice(1));
  page.show([caption(first.text)]);
  expect(pending(page).source).toEqual({ ...first.source, revision: "2", finalized: true });
});

it("separates document epochs and meeting sessions", async () => {
  const { page, first } = await observe();
  page.reload();
  await page.poll();
  const reloaded = pending(page).source;
  expect(reloaded.id).not.toBe(first.source.id);
  expect(reloaded.epoch).not.toBe(first.source.epoch);
  await page.poll("session-2");
  const next = onlySourcedLine(page.read(false, "session-2").pendingLines).source;
  expect(next.id).toMatch(/^session-2:/);
  expect(next.id).not.toBe(reloaded.id);
  expect(page.read(false, "session-1").sessionMatched).toBe(false);
});

it("keeps own-echo authority sticky until a DOM row changes speaker", async () => {
  const parent = new CaptionNode("");
  const row = new CaptionNode(`Alice\n${words}`, {}, parent);
  const { page, first } = await observe(row);
  const id = first.source.id;
  page.markSelf(parent, "true");
  const self = pending(page);
  expect(self.source).toMatchObject({ id, ownEcho: true });
  page.markSelf(row, "false");
  const other = pending(page);
  expect(other.source).toMatchObject({ id, ownEcho: true });
  expect(other.provenance?.self).toBe("other");
  expect(self.provenance?.self).toBe("self");
  expect(first.provenance?.self).toBe("unknown");
  settle(page);
  page.show([caption(words, "false")]);
  const replacement = pending(page);
  expect(replacement.source).toMatchObject({ id, ownEcho: true });
  const finalized = page.read(true).lines.at(-1);
  expect(finalized?.source).toMatchObject({ id, ownEcho: true, finalized: true });
  row.textContent = "Assistant\nNew speech";
  row.setAttribute("data-is-self", "true");
  page.show([row]);
  const spoken = pending(page);
  settle(page);
  row.textContent = "Bob\nNew speech";
  row.setAttribute("data-is-self", "false");
  page.advance(5_000);
  page.show([row]);
  const next = pending(page);
  expect(next.source.id).not.toBe(spoken.source.id);
  expect(next.source.ownEcho).toBe(false);
  expect(next.provenance).toMatchObject({ speaker: "Bob", self: "other" });
});

it("does not finalize a shared source while a duplicate row is still visible", async () => {
  const rows = [caption(words, "false"), caption(words, "false")];
  const page = createCaptionPage(rows);
  await page.poll();
  const initial = page.read().pendingLines;
  expect(initial[0]?.source).toEqual(initial[1]?.source);
  expect(initial[0]?.provenance?.observationId).not.toBe(initial[1]?.provenance?.observationId);
  const survivor = rows[1]!;
  page.show([survivor]);
  const retired = onlySourcedLine(lines(page));
  const live = pending(page);
  expect(retired.source).toMatchObject({ id: live.source.id, revision: "1", finalized: false });
  expect(retired.provenance).toEqual(initial[0]?.provenance);
  expect(live.provenance).toEqual(initial[1]?.provenance);
  revise(page, survivor, words + " only after approval");
  const edited = pending(page);
  expect(edited.source).toMatchObject({ id: live.source.id, revision: "2", finalized: false });
  settle(page);
  expect(page.read().pendingLines).toEqual([]);
  expect(lines(page).at(-1)?.source).toMatchObject({ id: live.source.id, finalized: true });
});

it("reads each speaker block in Meet's captions region as its own turn", async () => {
  const bob = captionBlock("Bob", "I can help", "devices");
  const region = captionRegion(captionBlock("Alice", words), bob);
  const page = createCaptionPage([region]);
  await page.poll();
  const turns = () => page.read().pendingLines.map((line) => [line.speaker, line.text]);
  expect(turns()).toEqual([
    ["Alice", words],
    ["Bob", "I can help"],
  ]);
  const source = page.read().pendingLines[1]?.source;
  bob.children[1]!.textContent = "I can help with that";
  page.show([region]);
  expect(turns()).toEqual([
    ["Alice", words],
    ["Bob", "I can help with that"],
  ]);
  expect(page.read().pendingLines[1]?.source?.id).toBe(source?.id);
  expect(lines(page)).toEqual([]);
});

const writable = { readOnly: false };
const captionsStayedOff =
  "Meet captions did not turn on after 6 clicks; turn them on in the Meet tab.";

it("turns captions on through Meet's Captions and translation panel", async () => {
  const panel = new CaptionNode("", {
    "aria-label": "Captions and translation",
    "aria-expanded": "false",
  });
  const toggle = new CaptionNode("", { "aria-label": "Turn on captions" });
  const page = createCaptionPage([], [panel]);
  const clicks: string[] = [];
  panel.click = () => {
    clicks.push("panel");
    panel.setAttribute("aria-expanded", "true");
    page.setControls([panel, toggle]);
  };
  toggle.click = () => clicks.push("toggle");
  const check = (milliseconds = 1_000) => {
    page.advance(milliseconds);
    page.show([]);
  };
  await page.poll();
  check();
  check();
  expect(clicks).toEqual([]);
  await page.poll("session-1", writable);
  expect(clicks).toEqual([]);
  check();
  expect(clicks).toEqual(["panel"]);
  check();
  expect(clicks).toEqual(["panel", "toggle"]);
  check(60_000);
  expect(clicks).toEqual(["panel", "toggle"]);
  page.show([captionRegion(captionBlock("Alice", words))]);
  expect(await page.poll("session-1", writable)).toMatchObject({
    captioning: true,
    captionsEnabledAttempted: true,
  });
  expect(clicks).toEqual(["panel", "toggle"]);
});

it("retries a captions toggle that still reads Turn on captions, within a budget", async () => {
  const clicksUntil = async (works: (click: number) => boolean) => {
    const toggle = new CaptionNode("", { "aria-label": "Turn on captions" });
    const page = createCaptionPage([], [toggle]);
    let clicks = 0;
    toggle.click = () => {
      clicks += 1;
      if (works(clicks)) {
        toggle.setAttribute("aria-label", "Turn off live captions");
      }
    };
    await page.poll("session-1", writable);
    for (let check = 0; check < 20; check += 1) {
      page.advance(10_000);
      page.show([]);
    }
    return { clicks, status: await page.poll("session-1", writable) };
  };
  expect((await clicksUntil((click) => click === 2)).clicks).toBe(2);
  const lastClickWorks = await clicksUntil((click) => click === 6);
  expect(lastClickWorks.clicks).toBe(6);
  expect(lastClickWorks.status.notes).not.toContain(captionsStayedOff);
  const exhausted = await clicksUntil(() => false);
  expect(exhausted.clicks).toBe(6);
  expect(exhausted.status.notes).toContain(captionsStayedOff);
});

it("waits out the last captions click before reporting that captions stayed off", async () => {
  const toggle = new CaptionNode("", { "aria-label": "Turn on captions" });
  const page = createCaptionPage([], [toggle]);
  let clicks = 0;
  toggle.click = () => {
    clicks += 1;
  };
  await page.poll("session-1", writable);
  for (let check = 0; check < 5; check += 1) {
    page.advance(10_000);
    page.show([]);
  }
  expect(clicks).toBe(5);
  page.advance(10_000);
  const lastClick = await page.poll("session-1", writable);
  expect(clicks).toBe(6);
  expect(lastClick.notes).not.toContain(captionsStayedOff);
  page.advance(10_000);
  expect((await page.poll("session-1", writable)).notes).toContain(captionsStayedOff);
});
