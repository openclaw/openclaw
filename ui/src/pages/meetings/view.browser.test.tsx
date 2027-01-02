import type { CDPSession } from "@vitest/browser-playwright";
import { createSignal } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import "../../styles.css";
import "./meetings.css";
import { meetingEntry, meetingPage } from "../../test-helpers/transcripts.test-support.ts";
import type { TranscriptsViewProps } from "./view-types.ts";
import { TranscriptsView } from "./view.tsx";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");
let container: HTMLElement;
let updateView: (props: TranscriptsViewProps) => void;
let props: TranscriptsViewProps;
const query = (selector: string) => container.querySelector<HTMLElement>(selector)!;
const rect = (element: Element) => element.getBoundingClientRect();
const speech = { sequence: 0, speakerLabel: "Avery", text: "Unbroken".repeat(120) };
async function viewport(width = 1440, height = 1000) {
  const { page } = await import("vitest/browser");
  await page.viewport(width, height);
}
beforeEach(async () => {
  await viewport();
  props = {
    basePath: "",
    now: Date.parse(meetingEntry.updatedAt),
    search: "?selector=meeting",
    drafts: {},
    onDraft: vi.fn(),
    connection: "connected",
    allowed: true,
    list: { sessions: [meetingEntry], nextCursor: null },
    listRead: () => {},
    listLoading: false,
    listError: null,
    reader: {
      summary: structuredClone(meetingPage),
      pages: [{ ...meetingPage, utterances: [speech] }],
      read: () => {},
      loading: false,
      error: null,
    },
    readerTab: "text",
    summaryGenerating: false,
    exporting: false,
    downloadStarted: false,
    onNavigate: vi.fn(),
    onOpenCaptureSettings: vi.fn(),
    onRefresh: vi.fn(),
    onReaderRetry: vi.fn(),
    onReaderTab: vi.fn(),
    onDownload: vi.fn(),
  };
  const [value, setValue] = createSignal(props);
  updateView = (next) => {
    setValue({ ...next });
    flush();
  };
  ({ container } = mountSolid(() => <TranscriptsView {...value()} />));
});

describe.skipIf(!hasBrowserLayout)("meeting transcript responsive reader", () => {
  it("keeps the focused meeting when its language or local clock changes", async () => {
    const { cdp } = await import("vitest/browser");
    const browser: CDPSession = cdp();
    const restore = captureI18nStateForTesting();
    try {
      await browser.send("Emulation.setLocaleOverride", { locale: "en_US" });
      const newYork = "America/New_York";
      const kuwait = "Asia/Kuwait";
      const refresh = () =>
        updateView({ ...props, list: { sessions: [meetingEntry], nextCursor: null } });
      await browser.send("Emulation.setTimezoneOverride", { timezoneId: newYork });
      await i18n.setLocale("en");
      refresh();
      const link = query(".meetings-day a");
      link.focus();
      expect(document.activeElement).toBe(link);

      await browser.send("Emulation.setTimezoneOverride", { timezoneId: kuwait });
      await i18n.setLocale("de");
      flush();
      const start = new Date(meetingEntry.startedAt);
      expect(query(".meetings-day h2").textContent).toBe(
        start.toLocaleDateString("de", {
          year: "numeric",
          month: "long",
          day: "numeric",
          timeZone: newYork,
        }),
      );
      expect(query(".meetings-day time").textContent).toBe(
        start.toLocaleTimeString("de", { hour: "2-digit", minute: "2-digit", timeZone: newYork }),
      );
      expect(document.activeElement).toBe(link);

      for (const timezoneId of [newYork, kuwait, newYork]) {
        await browser.send("Emulation.setTimezoneOverride", { timezoneId });
        refresh();
        expect(query(".meetings-day time").textContent).toBe(
          start.toLocaleTimeString("de", { hour: "2-digit", minute: "2-digit" }),
        );
        expect(document.activeElement).toBe(link);
      }
    } finally {
      await browser.send("Emulation.setTimezoneOverride", { timezoneId: "" });
      await browser.send("Emulation.setLocaleOverride", { locale: "" });
      await restore();
    }
  });

  it("keeps long speaker text inside the reading column and switches to a mobile drill-in", async () => {
    await viewport(1320, 900);
    const library = query(".transcripts-library");
    const reader = query(".transcripts-reader");
    expect(getComputedStyle(library).display).not.toBe("none");
    expect(rect(reader).left).toBeGreaterThanOrEqual(rect(library).right - 1);
    expect(reader.scrollWidth).toBeLessThanOrEqual(reader.clientWidth + 1);
    await viewport(390, 844);
    expect(getComputedStyle(library).display).toBe("none");
    expect(rect(reader).right).toBeLessThanOrEqual(window.innerWidth + 1);
    expect(reader.scrollWidth).toBeLessThanOrEqual(reader.clientWidth + 1);
    updateView({ ...props, readerTab: "summary" });
    expect(query('[role="tabpanel"]').getAttribute("aria-labelledby")).toBe(
      "transcript-reader-tab-summary",
    );
  });
  it("uses themed search controls and keeps the third library entry above the fold", async () => {
    props.list = {
      ...props.list!,
      sessions: [
        ...props.list!.sessions,
        { ...meetingEntry, selector: "second" },
        { ...meetingEntry, selector: "third" },
      ],
    };
    updateView(props);
    const libraryStyle = getComputedStyle(query('input[name="query"]'));
    const readerStyle = getComputedStyle(query('input[name="find"]'));
    for (const property of ["backgroundColor", "borderRadius"] as const) {
      expect(readerStyle[property]).toBe(libraryStyle[property]);
    }
    const third = container.querySelectorAll(".transcripts-list__entry")[2]!;
    expect(rect(third).bottom).toBeLessThan(window.innerHeight);
    expect(query(".transcripts-filters__trigger").getAttribute("aria-expanded")).not.toBe("true");
    const overview = "A readable summary of the decisions and follow-up work. ".repeat(5);
    props.search = "";
    props.list = {
      ...props.list!,
      sessions: [{ ...meetingEntry, overview }, ...props.list!.sessions.slice(1)],
    };
    updateView(props);
    expect(container.querySelector(".transcripts-reader")).toBeNull();
    expect(rect(query(".transcripts-library")).width).toBeGreaterThan(600);
    const preview = query(".meetings-row__overview");
    expect(preview.textContent).toBe(overview);
    expect(rect(preview).height).toBeGreaterThan(
      Number.parseFloat(getComputedStyle(preview).lineHeight),
    );
    expect(preview.scrollWidth).toBeLessThanOrEqual(preview.clientWidth + 1);
  });

  it("preserves stored Markdown notes while keeping transcript speech in its own tab", async () => {
    props.readerTab = "summary";
    props.reader.summary!.summary!.markdown =
      "# Design review\n\nFirst paragraph.\n\nSecond paragraph.\n\n## Next steps\n- Follow up.\n\n```md\n## Transcript\nA heading example, not recorded speech.\n```\n\n## Transcript\n- Avery: Raw recorded speech.\n";
    updateView(props);
    const notes = query(".meetings-notes");
    expect(
      ["h2", "p", "li"].map((tag) => [...notes.querySelectorAll(tag)].map((el) => el.textContent)),
    ).toEqual([["Next steps"], ["First paragraph.", "Second paragraph."], ["Follow up."]]);
    expect(notes.textContent).not.toContain("Raw recorded speech.");
    expect(notes.querySelector("code")?.textContent).toContain("## Transcript");
    const paragraphs = notes.querySelectorAll("p");
    const lineHeight = Number.parseFloat(getComputedStyle(paragraphs[0]!).lineHeight);
    expect(rect(paragraphs[1]!).top - rect(paragraphs[0]!).bottom).toBeLessThan(lineHeight * 2);
  });
});
