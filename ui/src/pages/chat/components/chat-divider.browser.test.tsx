import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { ChatItem } from "../../../lib/chat/chat-types.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { compileTranscriptSearch } from "../chat-transcript-query.ts";
import { ChatNotice } from "./chat-notice-view.tsx";
import { watchChatSearchHighlight } from "./chat-search-highlight.ts";
import { TranscriptSearchState } from "./chat-transcript-search-state.ts";
import "../../../styles/base.css";
import "../../../styles/chat/grouped.css";
import "../../../styles/chat/text.css";

const root = document.documentElement;
const originalTheme = root.getAttribute("data-theme");
const originalMode = root.getAttribute("data-theme-mode");
const originalViewport = { width: window.innerWidth, height: window.innerHeight };

afterEach(async () => {
  cleanupSolid();
  for (const [attribute, value] of [
    ["data-theme", originalTheme],
    ["data-theme-mode", originalMode],
  ] as const) {
    if (value === null) {
      root.removeAttribute(attribute);
    } else {
      root.setAttribute(attribute, value);
    }
  }
  await page.viewport(originalViewport.width, originalViewport.height);
});

it.each([
  ["light", 1280],
  ["dark", 1280],
  ["light", 390],
  ["dark", 390],
] as const)("shows plugin steering as a collapsed row in %s at %ipx", async (theme, width) => {
  root.dataset.theme = theme;
  root.dataset.themeMode = theme;
  await page.viewport(width, 900);
  const label = "release-review-plugin-with-a-long-unbroken-display-name";
  const item: Extract<ChatItem, { kind: "notice" }> = {
    kind: "notice",
    key: "plugin-steering",
    icon: "compass",
    label,
    timestamp: new Date(2026, 9, 16, 14, 37).getTime(),
    text: "Check the **rollback path** before continuing.",
    collapsedBody: true,
    showTimestamp: true,
  };
  const view = mountSolid(() => <ChatNotice item={item} />);
  await expect.element(page.getByText(label)).toBeVisible();
  const row = view.container.querySelector<HTMLDetailsElement>("details.chat-notice-inline")!;
  const summary = row.querySelector<HTMLElement>("summary")!;
  const body = row.querySelector<HTMLElement>(".chat-notice__body")!;
  const time = row.querySelector<HTMLElement>(".chat-notice-inline__time")!;

  expect(time.textContent).toBe("2:37 PM");
  expect(row.open).toBe(false);
  await expect.element(body).not.toBeVisible();
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);

  summary.focus();
  await userEvent.keyboard("{Enter}");
  expect(row.open).toBe(true);
  await expect.element(body).toBeVisible();
  expect(body.textContent?.trim()).toBe("Check the rollback path before continuing.");
  expect(body.querySelector("strong")?.textContent).toBe("rollback path");
  const chevron = row.querySelector<HTMLElement>(".chat-notice-inline__chevron")!;
  await Promise.all(chevron.getAnimations().map((animation) => animation.finished));
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  expect(getComputedStyle(body).textAlign).not.toBe("center");

  await userEvent.click(summary);
  expect(row.open).toBe(false);
  await expect.element(body).not.toBeVisible();
});

it.each([
  ["an open", undefined],
  ["a collapsed", true],
] as const)(
  "offers %s notice's text to transcript search highlighting",
  async (_name, collapsedBody) => {
    const item: Extract<ChatItem, { kind: "notice" }> = {
      kind: "notice",
      key: "search-notice",
      icon: "cpu",
      label: "Guidance",
      timestamp: new Date(2026, 9, 16, 14, 37).getTime(),
      text: "Check the **rollback path** before continuing.",
      ...(collapsedBody ? { collapsedBody } : {}),
    };
    const view = mountSolid(() => <ChatNotice item={item} />);
    const search = new TranscriptSearchState();
    const stop = watchChatSearchHighlight(view.container, search);
    search.toggle();
    search.setQuery(compileTranscriptSearch("the rollback"));
    try {
      await expect
        .poll(() =>
          Array.from(CSS.highlights.get("openclaw-chat-search") ?? [], (range) =>
            range instanceof Range ? range.toString() : null,
          ),
        )
        .toEqual(["the ", "rollback"]);
      expect(view.container.querySelector("details")?.open ?? true).toBe(true);
    } finally {
      stop();
    }
  },
);

it("wraps a long literal output line so a match at its end shows in a phone-width chat", async () => {
  await page.viewport(390, 844);
  const line = `[build] ${"step ".repeat(34)}LONG_LINE_END_MARKER`;
  const item: Extract<ChatItem, { kind: "notice" }> = {
    kind: "notice",
    key: "recovered-output",
    icon: "terminal",
    label: "Command output recovered after restart",
    timestamp: new Date(2026, 9, 16, 14, 37).getTime(),
    text: `Saved output.\n\n\`\`\`text\n${line}\n\`\`\``,
    collapsedBody: true,
  };
  const view = mountSolid(() => <ChatNotice item={item} />);
  const search = new TranscriptSearchState();
  const stop = watchChatSearchHighlight(view.container, search);
  search.toggle();
  search.setQuery(compileTranscriptSearch("LONG_LINE_END_MARKER"));
  try {
    await expect
      .poll(() =>
        Array.from(CSS.highlights.get("openclaw-chat-search") ?? [], (range) =>
          range instanceof Range ? range.toString() : null,
        ),
      )
      .toEqual(["LONG_LINE_END_MARKER"]);
    const pre = view.container.querySelector("pre")!;
    const [match] = CSS.highlights.get("openclaw-chat-search")!;
    const box = (match as Range).getBoundingClientRect();
    expect(pre.textContent).toBe(`${line}\n`);
    expect(pre.scrollWidth).toBeLessThanOrEqual(pre.clientWidth);
    expect(box.right).toBeLessThanOrEqual(pre.getBoundingClientRect().right);
  } finally {
    stop();
  }
});
