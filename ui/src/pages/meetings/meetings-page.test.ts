import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { meetingEntry } from "../../test-helpers/transcripts.test-support.ts";
import { button, meetingPage, mount } from "./meetings-page.test-support.tsx";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function selectTab(page: Element, tab: "text" | "summary") {
  page
    .querySelector<HTMLElement>(`#transcript-reader-tab-${tab}`)!
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}

describe("meeting transcript library", () => {
  it("opens capture settings through the router while preserving modified link activation", async () => {
    const request = vi.fn(async () => ({ sessions: [], nextCursor: null }));
    const { page, navigate } = mount(request);
    await waitForSolid(() =>
      expect(page.querySelector('a[href*="settings/communications"]')).not.toBeNull(),
    );
    const link = page.querySelector<HTMLAnchorElement>('a[href*="settings/communications"]')!;
    const modified = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    link.dispatchEvent(modified);
    expect(modified.defaultPrevented).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    const primary = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(primary);
    expect(primary.defaultPrevented).toBe(true);
    expect(navigate).toHaveBeenCalledWith("communications", {
      search: "?section=transcripts",
      hash: "#settings-communications-meeting-capture",
    });
  });

  it("opens Summary by default and refreshes an explicitly selected Transcript through completion", async () => {
    vi.useFakeTimers();
    let detail = {
      ...meetingPage,
      session: { ...meetingEntry, active: true, hasSummary: false, utteranceCount: 0 },
      summary: undefined as typeof meetingPage.summary | undefined,
      utterances: [] as typeof meetingPage.utterances,
      nextCursor: null,
    };
    const pending = deferred();
    let hold = false;
    const request = vi.fn(async (method: string) => {
      if (hold) {
        await pending.promise;
      }
      return method === "transcripts.list"
        ? { sessions: [detail.session], nextCursor: null }
        : detail;
    });
    const { page } = mount(request, "?selector=meeting");
    await waitForSolid(() => expect(page.querySelector(".transcripts-summary")).not.toBeNull());
    expect(page.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      "Summary",
    );
    selectTab(page, "text");
    flush();
    expect(page.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      "Transcript",
    );
    await waitForSolid(() =>
      expect(page.querySelector(".transcripts-reader")?.textContent).toContain(
        "Waiting for speech",
      ),
    );
    const filter = page.querySelector<HTMLInputElement>('input[name="query"]')!;
    filter.value = "unsubmitted filter";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    const selectedRow = page.querySelector(".transcripts-list__entry");
    hold = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(page.querySelector(".transcripts-list__entry")).toBe(selectedRow);
    expect(page.querySelector(".meetings-loading")).toBeNull();
    expect(page.querySelector(".transcripts-reader")?.textContent).toContain("Waiting for speech");
    const pendingCount = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(request).toHaveBeenCalledTimes(pendingCount);
    hold = false;
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    detail = {
      ...detail,
      session: { ...detail.session, utteranceCount: 1 },
      utterances: meetingPage.utterances,
    };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(page.textContent).toContain("Keep the reader quiet and readable.");
    expect(page.querySelectorAll(".transcripts-utterances li")).toHaveLength(1);
    expect(filter.value).toBe("unsubmitted filter");
    expect(page.querySelector(".transcripts-reader__header")?.textContent).toContain(
      "1 saved utterances",
    );
    detail = { ...detail, session: { ...detail.session, active: false } };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(page.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      "Transcript",
    );
    selectTab(page, "summary");
    flush();
    detail = {
      ...detail,
      session: { ...detail.session, hasSummary: true },
      summary: meetingPage.summary,
    };
    await vi.advanceTimersByTimeAsync(3_000);
    await waitForSolid(() =>
      expect(page.querySelector(".transcripts-summary")?.textContent).toContain(
        "Reader layout discussed.",
      ),
    );
  });

  const stoppedPage = {
    ...meetingPage,
    session: { ...meetingEntry, stoppedAt: meetingEntry.updatedAt, utteranceCount: 251 },
  };

  function oversizedSpeech() {
    return new GatewayRequestError({
      code: "INVALID_REQUEST",
      message: "Page too large",
      details: { type: "transcript_result_too_large" },
    });
  }

  it("widens only the interior page and preserves all 151 rows if the tail cannot refresh", async () => {
    const utterances = Array.from({ length: 151 }, (_, sequence) => ({
      sequence,
      text: `Speech ${sequence}`,
    }));
    const session = { ...stoppedPage.session, utteranceCount: utterances.length };
    const reads: Array<[number, number]> = [];
    let refreshing = false;
    const request = vi.fn(async (method: string, params: { cursor?: string; limit?: number }) => {
      if (method === "transcripts.list") {
        return { sessions: [session], nextCursor: null };
      }
      if (params.limit === undefined) {
        return { ...stoppedPage, session };
      }
      const start = Number(params.cursor ?? 0);
      reads.push([start, params.limit]);
      if (refreshing) {
        throw oversizedSpeech();
      }
      const end = start + params.limit;
      return {
        session,
        utterances: utterances.slice(start, end),
        nextCursor: end < utterances.length ? String(end) : null,
      };
    });
    const { page } = mount(request, "?selector=meeting&tab=transcript");
    const rows = () =>
      [...page.querySelectorAll(".transcripts-utterances p")].map((p) => p.textContent);
    await waitForSolid(() => expect(rows()).toHaveLength(151));
    expect(rows()).toEqual(utterances.map((row) => row.text));
    expect(reads).toEqual([
      [0, 50],
      [50, 100],
      [150, 50],
    ]);
    refreshing = true;
    button(page, "Refresh").click();
    await waitForSolid(() => expect(page.textContent).toContain("Page too large"));
    expect(reads.slice(3)).toEqual([[150, 50]]);
    expect(rows()).toEqual(utterances.map((row) => row.text));
  });

  it.each([
    ["manual", "even"],
    ["automatic", "even"],
    ["manual", "front-heavy"],
    ["automatic", "front-heavy"],
  ])(
    "refreshes only the newest speech on %s refresh with %s page sizes",
    async (mode, distribution) => {
      vi.useFakeTimers();
      const refresh = deferred();
      const reads: Array<[number, number]> = [];
      const labels = Array.from({ length: 150 }, (_, i) => `Speech ${i}`);
      let notes = "";
      const detail = () => ({
        session: { ...stoppedPage.session, utteranceCount: labels.length },
        summary: { ...meetingPage.summary, markdown: notes },
        nextCursor: null,
      });
      const pageAt = (start: number, limit: number) => {
        const end = start + limit;
        return {
          ...detail(),
          utterances: labels.slice(start, end).map((label, i) => {
            const sequence = start + i;
            const olderHalf = sequence >= 50 && sequence < 100;
            const size = distribution === "even" ? 10_300 : olderHalf ? 20_600 : 0;
            return { sequence, text: label + "|" + "x".repeat(size) };
          }),
          nextCursor: end < labels.length ? String(end) : null,
        };
      };
      const fits = (result: ReturnType<typeof pageAt>) =>
        new TextEncoder().encode(JSON.stringify(result)).byteLength <= 1024 * 1024;
      const request = vi.fn(async (method: string, params: { cursor?: string; limit?: number }) => {
        if (method === "transcripts.list") {
          return { sessions: [detail().session], nextCursor: null };
        }
        if (params.limit === undefined) {
          return detail();
        }
        const start = Number(params.cursor ?? 0);
        reads.push([start, params.limit]);
        const result = pageAt(start, params.limit);
        if (!fits(result)) {
          throw oversizedSpeech();
        }
        if (notes && start === 100) {
          await refresh.promise;
        }
        return result;
      });
      const { page } = mount(request, "?selector=meeting&tab=transcript");
      const rows = () =>
        [...page.querySelectorAll(".transcripts-utterances p")].map(
          (p) => p.textContent?.split("|", 1)[0],
        );
      const accepted = [...labels];
      expect(fits(pageAt(50, 100))).toBe(true);
      await waitForSolid(() => expect(rows()).toEqual(accepted));
      const initialReads = reads.length;
      notes = "n".repeat(24_000);
      labels[100] = "Updated start of tail";
      labels[149] = "Updated end of tail";
      labels.push("New final utterance");
      expect(fits(pageAt(50, 100))).toBe(false);
      expect(fits(pageAt(50, 50))).toBe(distribution === "even");
      expect(fits(pageAt(100, 50))).toBe(true);
      if (mode === "manual") {
        button(page, "Refresh").click();
      } else {
        await vi.advanceTimersByTimeAsync(3_000);
      }
      await waitForSolid(() => expect(reads.slice(initialReads)).toEqual([[100, 50]]));
      expect(rows()).toEqual(accepted);
      refresh.resolve();
      await waitForSolid(() => expect(rows()).toEqual(labels));
      expect(reads).toEqual([
        [0, 50],
        [50, 50],
        [100, 50],
        [100, 50],
        [150, 50],
      ]);
      expect(page.textContent).not.toContain("Page too large");
    },
  );

  it("keeps smaller pages after an oversized continuation until the query changes", async () => {
    const reads: Array<[string | undefined, number]> = [];
    const request = vi.fn(
      async (method: string, params: { cursor?: string; limit?: number; query?: string }) => {
        if (method === "transcripts.list") {
          return { sessions: [], nextCursor: null };
        }
        if (params.limit === undefined) {
          return stoppedPage;
        }
        reads.push([params.cursor, params.limit]);
        if (!params.query && params.cursor === "more" && params.limit === 100) {
          throw oversizedSpeech();
        }
        const sequence = params.cursor === "last" ? 2 : params.cursor ? 1 : 0;
        return {
          session: stoppedPage.session,
          utterances: [{ sequence, text: `${params.query ?? "Speech"} page ${sequence}` }],
          nextCursor: ["more", "last", null][sequence],
        };
      },
    );
    const { page, setSearch } = mount(request, "?selector=meeting&tab=transcript");
    await waitForSolid(() => expect(page.textContent).toContain("Speech page 2"));
    expect(page.textContent).toContain("Speech page 1");
    expect(reads).toEqual([
      [undefined, 50],
      ["more", 100],
      ["more", 50],
      ["last", 50],
    ]);
    setSearch("?selector=meeting&tab=transcript&find=Match");
    await waitForSolid(() => expect(page.textContent).toContain("Match page 2"));
    expect(reads.slice(4)).toEqual([
      [undefined, 50],
      ["more", 50],
      ["last", 50],
    ]);
    setSearch("?selector=meeting&tab=transcript");
    await waitForSolid(() => expect(page.textContent).toContain("Speech page 2"));
    expect(reads.slice(7)).toEqual([
      [undefined, 50],
      ["more", 100],
      ["more", 50],
      ["last", 50],
    ]);
  });

  it("does not retry an oversized continuation after switching meetings", async () => {
    const old = deferred<unknown>();
    const limits: number[] = [];
    const request = vi.fn(
      (method: string, params: { selector?: string; cursor?: string; limit?: number }) => {
        if (method === "transcripts.list") {
          return Promise.resolve({ sessions: [], nextCursor: null });
        }
        if (params.selector === "old" && params.limit !== undefined) {
          limits.push(params.limit);
          return params.cursor
            ? old.promise
            : Promise.resolve({ ...stoppedPage, nextCursor: "more" });
        }
        return Promise.resolve(meetingPage);
      },
    );
    const { page, setSearch } = mount(request, "?selector=old&tab=transcript");
    await waitForSolid(() => expect(limits).toEqual([50, 100]));
    setSearch("?selector=new&tab=transcript");
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "transcripts.get",
        expect.objectContaining({ selector: "new", limit: 50 }),
        expect.anything(),
      ),
    );
    old.reject(oversizedSpeech());
    await old.promise.catch(() => {});
    flush();
    expect(limits).toEqual([50, 100]);
    expect(page.textContent).not.toContain("Page too large");
  });

  it("keeps the selected notes and speech pages while Refresh updates the current page", async () => {
    const pending = deferred<typeof stoppedPage>();
    let refreshing = false;
    const request = vi.fn(
      async (method: string, params: { includeUtterances?: boolean; cursor?: string }) => {
        if (method === "transcripts.list") {
          return { sessions: [stoppedPage.session], nextCursor: null };
        }
        if (refreshing) {
          return pending.promise;
        }
        if (params.cursor) {
          return { ...stoppedPage, utterances: [{ sequence: 1, text: "Last speech page" }] };
        }
        return {
          ...stoppedPage,
          nextCursor: params.includeUtterances ? "more" : null,
        };
      },
    );
    const { page } = mount(request, "?selector=meeting&tab=transcript");
    await waitForSolid(() => expect(page.textContent).toContain("Last speech page"));
    const heading = page.querySelector(".transcripts-reader__header");
    refreshing = true;
    button(page, "Refresh").click();
    flush();
    expect(page.querySelector(".transcripts-reader__header")).toBe(heading);
    expect(page.textContent).toContain("Keep the reader quiet and readable.");
    expect(page.textContent).toContain("Last speech page");
    expect(request).toHaveBeenLastCalledWith(
      "transcripts.get",
      expect.objectContaining({ cursor: "more", limit: 100 }),
      expect.anything(),
    );
    selectTab(page, "summary");
    await waitForSolid(() => expect(page.textContent).toContain("Reader layout discussed."));
    pending.resolve(stoppedPage);
    await waitForSolid(() =>
      expect(page.querySelector(".transcripts-reader")?.getAttribute("aria-busy")).toBe("false"),
    );
  });

  it("reuses each pending manual reader refresh without blocking later refreshes", async () => {
    const summary = deferred<typeof meetingPage>();
    const speech = deferred<typeof meetingPage>();
    let holdSummary = false;
    let holdSpeech = false;
    const request = vi.fn(async (method: string, params: { includeUtterances?: boolean }) => {
      if (method === "transcripts.list") {
        return { sessions: [meetingEntry], nextCursor: null };
      }
      if (params.includeUtterances ? holdSpeech : holdSummary) {
        return params.includeUtterances ? speech.promise : summary.promise;
      }
      return meetingPage;
    });
    const { page } = mount(request, "?selector=meeting&tab=summary");
    const counts = () => {
      const reads = request.mock.calls.filter(([method]) => method === "transcripts.get");
      return {
        list: request.mock.calls.length - reads.length,
        summary: reads.filter(([, params]) => !params.includeUtterances).length,
        speech: reads.filter(([, params]) => params.includeUtterances).length,
      };
    };
    const refresh = () => button(page, "Refresh");
    const clickRefresh = async () => {
      await waitForSolid(() => expect(refresh().disabled).toBe(false));
      refresh().click();
      flush();
    };
    const expectReaderIdle = async () =>
      waitForSolid(() =>
        expect(page.querySelector(".transcripts-reader")?.getAttribute("aria-busy")).toBe("false"),
      );

    await expectReaderIdle();
    request.mockClear();
    holdSummary = true;
    holdSpeech = true;
    await clickRefresh();
    expect(counts()).toEqual({ list: 1, summary: 1, speech: 1 });
    expect(page.querySelector(".transcripts-summary")?.textContent).toContain(
      "Reader layout discussed.",
    );
    await clickRefresh();
    expect(counts()).toEqual({ list: 2, summary: 1, speech: 1 });

    holdSummary = false;
    summary.resolve(meetingPage);
    await expectReaderIdle();
    await clickRefresh();
    expect(counts()).toEqual({ list: 3, summary: 2, speech: 1 });

    holdSpeech = false;
    speech.resolve(meetingPage);
    selectTab(page, "text");
    await expectReaderIdle();
    await clickRefresh();
    expect(counts()).toEqual({ list: 4, summary: 3, speech: 2 });
  });

  it("pauses background reads when hidden, catches up on return, and stops on archive denial", async () => {
    vi.useFakeTimers();
    let denied = false;
    const firstPage = deferred<unknown>();
    const request = vi.fn(
      async (method: string, params: { includeUtterances?: boolean; cursor?: string }) => {
        if (denied) {
          throw new GatewayRequestError({ code: "FORBIDDEN", message: "Restricted" });
        }
        if (method === "transcripts.get" && params.includeUtterances) {
          return params.cursor
            ? {
                ...meetingPage,
                utterances: [{ sequence: 1, text: "Second page" }],
                nextCursor: null,
              }
            : firstPage.promise;
        }
        return method === "transcripts.list"
          ? { sessions: [meetingEntry], nextCursor: null }
          : { ...meetingPage, session: { ...meetingEntry, active: true } };
      },
    );
    const { page, unmount } = mount(request, "?selector=meeting&tab=summary");
    await waitForSolid(() => expect(page.textContent).toContain("Reader layout discussed."));
    expect(page.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      "Summary",
    );
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const initialCount = request.mock.calls.length;
    firstPage.resolve({
      ...meetingPage,
      session: { ...stoppedPage.session, active: true },
      nextCursor: "more",
    });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(request).toHaveBeenCalledTimes(initialCount);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.length).toBeGreaterThan(initialCount);
    selectTab(page, "text");
    flush();
    await waitForSolid(() =>
      expect(page.querySelectorAll(".transcripts-utterances li")).toHaveLength(2),
    );
    expect(
      [...page.querySelectorAll(".transcripts-utterances p")].map((entry) => entry.textContent),
    ).toEqual(["Keep the reader quiet and readable.", "Second page"]);
    expect(request).toHaveBeenCalledWith(
      "transcripts.get",
      expect.objectContaining({ cursor: "more", limit: 50 }),
      expect.anything(),
    );
    denied = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(page.textContent).toContain("Transcript access is restricted");
    expect(page.textContent).not.toContain("Reader layout discussed.");
    const deniedCount = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(9_000);
    expect(request).toHaveBeenCalledTimes(deniedCount);
    unmount();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(request).toHaveBeenCalledTimes(deniedCount);
  });

  it("renders complete large saved Markdown notes and exports them when a transcript page exceeds its budget", async () => {
    const data = "# Synthetic notes\n\nComplete text and stored summary.\n";
    const markdown = [
      "# Design review",
      "## Overview",
      "Previously saved large notes.",
      "x".repeat(1024 * 1024),
      "## Action items",
      "- **Avery** will follow up.",
      "![Meeting diagram](https://example.com/meeting.png)",
      "<aside>Imported source markup</aside>",
    ].join("\n\n");
    const request = vi.fn(async (method: string, params: { limit?: number }) => {
      if (method === "transcripts.list") {
        return { sessions: [], nextCursor: null };
      }
      if (method === "transcripts.export") {
        return {
          data: btoa(data),
          filename: "complete-notes.md",
          mimeType: "text/markdown",
        };
      }
      if (params.limit !== undefined) {
        throw new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Transcript page exceeds its byte limit",
          details: { type: "transcript_result_too_large" },
        });
      }
      return {
        ...meetingPage,
        utterances: undefined,
        summary: { ...meetingPage.summary, markdown },
      };
    });
    const createObjectURL = vi.fn(() => "blob:notes");
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = createObjectURL;
        static override revokeObjectURL = vi.fn();
      },
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe("complete-notes.md");
    });
    const blob = vi.spyOn(globalThis, "Blob");
    const { page } = mount(request, "?selector=meeting");
    await waitForSolid(() =>
      expect(page.querySelector(".transcripts-summary")?.textContent ?? "").toContain(
        "Previously saved large notes.",
      ),
    );
    const notes = page.querySelector(".meetings-notes")!;
    expect([...notes.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
      "Overview",
      "Action items",
    ]);
    expect(notes.querySelector("li strong")?.textContent).toBe("Avery");
    expect(notes.textContent).not.toContain("truncated");
    expect(notes.querySelector("img")).toBeNull();
    expect(notes.querySelector('a[href="https://example.com/meeting.png"]')).not.toBeNull();
    expect(notes.querySelector("aside")).toBeNull();
    expect(notes.textContent).toContain("<aside>Imported source markup</aside>");
    expect(page.textContent).not.toContain("Transcript page exceeds its byte limit");
    selectTab(page, "text");
    await waitForSolid(() =>
      expect(page.querySelector(".transcripts-reader [role=alert]")?.textContent).toContain(
        "Transcript page exceeds its byte limit",
      ),
    );
    button(page, "Download Markdown").click();
    await waitForSolid(() => expect(click).toHaveBeenCalledOnce());
    expect(blob).toHaveBeenCalledOnce();
    const [parts, options] = blob.mock.calls[0]!;
    expect(options).toEqual({ type: "text/markdown" });
    expect(parts).toHaveLength(1);
    expect(new TextDecoder().decode(parts![0] as Uint8Array)).toBe(data);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(page.textContent).toContain("Download started");
    selectTab(page, "summary");
    await waitForSolid(() =>
      expect(page.querySelector(".transcripts-summary")?.textContent ?? "").toContain(
        "Previously saved large notes.",
      ),
    );
    expect(page.textContent).not.toContain("Transcript page exceeds its byte limit");
  });

  it("preserves every filter draft across pending responses, and clears even uncommitted filters", async () => {
    const pending = deferred<unknown>();
    const request = vi.fn(() => pending.promise);
    const { page, setSearch } = mount(request);
    await waitForSolid(() => expect(request).toHaveBeenCalledOnce());
    page.querySelector<HTMLButtonElement>(".transcripts-filters__trigger")!.click();
    flush();
    const drafts = {
      query: "unsaved title",
      providerId: "caption",
      accountId: "work",
      agentId: "notes",
      startedAfter: "2026-08-01",
      startedBefore: "2026-09-01",
    };
    for (const [key, value] of Object.entries(drafts)) {
      const input = page.querySelector<HTMLInputElement>(`input[name="${key}"]`)!;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    pending.resolve({ sessions: [meetingEntry], nextCursor: null });
    await waitForSolid(() => expect(page.textContent).toContain("Design review"));
    for (const [key, value] of Object.entries(drafts)) {
      expect(page.querySelector<HTMLInputElement>(`input[name="${key}"]`)!.value).toBe(value);
    }
    button(page, "Clear filters").click();
    flush();
    expect(
      [...page.querySelectorAll<HTMLInputElement>(".transcripts-filters input")].every(
        (input) => input.value === "",
      ),
    ).toBe(true);
    setSearch("?query=from-history&accountId=other");
    flush();
    expect(page.querySelector<HTMLInputElement>('input[name="query"]')!.value).toBe("from-history");
    expect(page.querySelector<HTMLInputElement>('input[name="accountId"]')!.value).toBe("other");
    expect(page.querySelector(".transcripts-filters__trigger")?.classList).toContain("active");
    button(page, "Clear filters").click();
    flush();
    expect(page.querySelector<HTMLInputElement>('input[name="accountId"]')!.value).toBe("");
  });

  it("preserves reader search through pagination, tabs, and export updates, then submits and clears it", async () => {
    const more = deferred<unknown>();
    const download = deferred<unknown>();
    const request = vi.fn((method: string, params: { cursor?: string }) => {
      if (method === "transcripts.export") {
        return download.promise;
      }
      if (params.cursor) {
        return more.promise;
      }
      return Promise.resolve(
        method === "transcripts.list"
          ? { sessions: [], nextCursor: null }
          : { ...meetingPage, nextCursor: "more" },
      );
    });
    const { page, setSearch } = mount(request, "?tab=transcript&selector=meeting");
    await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
    const input = page.querySelector<HTMLInputElement>('input[name="find"]')!;
    input.value = "draft search";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(page.querySelector<HTMLInputElement>('input[name="find"]')!.value).toBe("draft search");
    more.resolve({ ...meetingPage, nextCursor: null });
    await waitForSolid(() => expect(button(page, "Download Markdown").disabled).toBe(false));
    selectTab(page, "summary");
    flush();
    expect(page.querySelector(".transcripts-summary")).not.toBeNull();
    selectTab(page, "text");
    flush();
    button(page, "Download Markdown").click();
    await waitForSolid(() => expect(page.textContent).toContain("Preparing download"));
    expect(page.querySelector<HTMLInputElement>('input[name="find"]')!.value).toBe("draft search");
    download.reject(new Error("Export unavailable"));
    await waitForSolid(() => expect(button(page, "Download Markdown").disabled).toBe(false));
    expect(page.querySelector<HTMLInputElement>('input[name="find"]')!.value).toBe("draft search");
    page
      .querySelector(".transcripts-search")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "transcripts.get",
        expect.objectContaining({ query: "draft search" }),
        expect.anything(),
      ),
    );
    button(page, "Clear search").click();
    await waitForSolid(() =>
      expect(page.querySelector<HTMLInputElement>('input[name="find"]')?.value).toBe(""),
    );
    setSearch("?tab=transcript&selector=other&find=history");
    await waitForSolid(() =>
      expect(page.querySelector<HTMLInputElement>('input[name="find"]')?.value).toBe("history"),
    );
  });

  it("sends bounded filters, resets paging, and opens the selected meeting summary before its transcript", async () => {
    const request = vi.fn(async (method: string) =>
      method === "transcripts.list"
        ? { sessions: [meetingEntry], nextCursor: "next-page" }
        : meetingPage,
    );
    const { page, routeSearch } = mount(request);
    await waitForSolid(() => expect(page.textContent).toContain("Design review"));
    const input = page.querySelector<HTMLInputElement>('input[name="query"]')!;
    expect(page.querySelector('a[href*="settings/communications"]')?.getAttribute("href")).toBe(
      "/settings/communications?section=transcripts#settings-communications-meeting-capture",
    );
    input.value = "design";
    page.querySelector<HTMLInputElement>('input[name="startedAfter"]')!.value = "2026-08-01";
    page.querySelector<HTMLInputElement>('input[name="startedBefore"]')!.value = "2026-09-01";
    page
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "transcripts.list",
        expect.objectContaining({
          query: "design",
          limit: 50,
          startedAfter: "2026-08-01T00:00:00.000Z",
          startedBefore: "2026-09-01T00:00:00.000Z",
        }),
        expect.anything(),
      ),
    );
    const nextPage = await waitForSolid(() => button(page, "Next page"));
    nextPage.click();
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "transcripts.list",
        expect.objectContaining({ cursor: "next-page", query: "design" }),
        expect.anything(),
      ),
    );
    button(page, "Clear filters").click();
    await waitForSolid(() => expect(new URLSearchParams(routeSearch()).has("cursor")).toBe(false));
    await waitForSolid(() => expect(page.querySelector(".transcripts-list__entry")).not.toBeNull());
    (page.querySelector(".transcripts-list__entry") as HTMLElement).click();
    await waitForSolid(() => expect(page.textContent).toContain("Reader layout discussed."));
    expect(page.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain(
      "Summary",
    );
    selectTab(page, "text");
    await waitForSolid(() =>
      expect(page.textContent).toContain("Keep the reader quiet and readable."),
    );
    expect(request).toHaveBeenCalledWith(
      "transcripts.get",
      expect.objectContaining({ selector: meetingEntry.selector, limit: 50 }),
      expect.anything(),
    );
    expect(page.textContent).toContain("No active capture subscription");
    expect(page.textContent).toContain("Last source utterance:");
    const sourceTime = page.querySelector(".transcripts-utterances time")!;
    expect(sourceTime.getAttribute("datetime")).toBe(meetingEntry.startedAt);
    expect(sourceTime.getAttribute("aria-label")).toContain("Source time:");
    expect(sourceTime.getAttribute("title")).toBe(sourceTime.getAttribute("aria-label"));
    expect(sourceTime.textContent).not.toContain("2026");
    expect(page.textContent).not.toContain("Last saved time");
  });

  it.each([
    { replacement: "filter", search: "", next: "?query=new", denied: false },
    {
      replacement: "selection",
      search: "?tab=transcript&selector=meeting&query=filter",
      next: "?tab=transcript&selector=other&query=filter",
      denied: true,
    },
  ])(
    "ignores an older list result after the $replacement changes",
    async ({ search, next, denied }) => {
      const old = deferred<unknown>();
      let replaced = false;
      const request = vi.fn((method: string) => {
        if (method === "transcripts.get") {
          return Promise.resolve(meetingPage);
        }
        return replaced
          ? Promise.resolve({
              sessions: [{ ...meetingEntry, title: "New result" }],
              nextCursor: null,
            })
          : old.promise;
      });
      const { page, setSearch } = mount(request, search);
      await waitForSolid(() =>
        expect(request).toHaveBeenCalledWith(
          "transcripts.list",
          expect.objectContaining(denied ? { query: "filter" } : {}),
          expect.anything(),
        ),
      );
      if (denied) {
        await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
      } else {
        expect(request).toHaveBeenCalledOnce();
      }
      replaced = true;
      setSearch(next);
      await waitForSolid(() => expect(page.textContent).toContain("New result"));
      if (denied) {
        old.reject(
          new GatewayRequestError({ code: "FORBIDDEN", message: "Old filtered list denial" }),
        );
      } else {
        old.resolve({ sessions: [{ ...meetingEntry, title: "Old result" }], nextCursor: null });
      }
      await old.promise.catch(() => {});
      flush();
      expect(page.textContent).not.toContain("Old result");
      expect(page.textContent).not.toContain("Transcript access is restricted");
      if (denied) {
        expect(page.textContent).toContain("Keep the reader quiet");
      }
    },
  );

  it("ignores stale reader pages after selection changes, then appends matching search pages", async () => {
    const old = deferred<unknown>();
    const request = vi.fn(
      (method: string, params: { selector?: string; query?: string; cursor?: string }) => {
        if (method === "transcripts.list") {
          return Promise.resolve({ sessions: [], nextCursor: null });
        }
        if (params.selector === "old") {
          return old.promise;
        }
        return Promise.resolve({
          ...meetingPage,
          session: { ...meetingEntry, selector: "new" },
          utterances: [
            {
              sequence: params.cursor ? 1 : 0,
              text: params.cursor ? "Second match" : "First match",
            },
          ],
          nextCursor: params.cursor ? null : "more",
        });
      },
    );
    const { page, setSearch } = mount(request, "?tab=transcript&selector=old");
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "transcripts.get",
        expect.objectContaining({ selector: "old" }),
        expect.anything(),
      ),
    );
    setSearch("?tab=transcript&selector=new&find=match");
    await waitForSolid(() => expect(page.textContent).toContain("First match"));
    await waitForSolid(() => expect(page.textContent).toContain("Second match"));
    expect(page.textContent).toContain("First match");
    old.resolve({ ...meetingPage, utterances: [{ sequence: 0, text: "Stale private text" }] });
    await old.promise;
    flush();
    expect(page.textContent).not.toContain("Stale private text");
    expect(request).toHaveBeenCalledWith(
      "transcripts.get",
      expect.objectContaining({ query: "match", cursor: "more", selector: "new" }),
      expect.anything(),
    );
  });

  it("clears private reader content on disconnect and does not restore a late response", async () => {
    const pending = deferred<unknown>();
    const request = vi.fn((method: string) =>
      method === "transcripts.list"
        ? Promise.resolve({ sessions: [], nextCursor: null })
        : pending.promise,
    );
    const { page, snapshot, notify } = mount(request, "?tab=transcript&selector=meeting");
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("transcripts.get", expect.anything(), expect.anything()),
    );
    snapshot.phase = "reconnecting";
    notify();
    pending.resolve(meetingPage);
    await waitForSolid(() =>
      expect(page.textContent).toContain(
        "You’re not connected to the Gateway. Reconnect to read meeting transcripts.",
      ),
    );
    expect(page.textContent).not.toContain("Keep the reader quiet");
  });

  it.each([
    ["empty", null, "No meetings yet."],
    ["failure", new Error("Archive unavailable"), "Couldn’t load transcripts. Try again."],
    [
      "restricted",
      new GatewayRequestError({ code: "FORBIDDEN", message: "Shared archive is restricted" }),
      "Transcript access is restricted",
    ],
    [
      "missing read scope",
      new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "Missing permission",
        details: {
          code: "MISSING_SCOPE",
          missingScope: "operator.read",
          requiredScopes: ["operator.read"],
        },
      }),
      "Transcript access is restricted",
    ],
  ])("shows an honest %s state", async (_label, error, expected) => {
    const request = vi.fn(async () => {
      if (error) {
        throw error;
      }
      return { sessions: [], nextCursor: null };
    });
    const { page } = mount(request);
    await waitForSolid(() => expect(page.textContent).toContain(expected));
  });

  it("does not request archive content without read permission", async () => {
    const request = vi.fn();
    const { page } = mount(request, "?tab=transcript&selector=private", ["operator.approvals"]);
    flush();
    expect(page.textContent).toContain("Transcript access is restricted");
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps a denied paginated archive hidden until a fresh first-page retry succeeds", async () => {
    const reads: ReturnType<typeof deferred<unknown>>[] = [];
    const summary = deferred<unknown>();
    const request = vi.fn((method: string, params: { includeUtterances?: boolean }) => {
      if (method === "transcripts.list") {
        return Promise.resolve({ sessions: [meetingEntry], nextCursor: null });
      }
      if (!params.includeUtterances) {
        return summary.promise;
      }
      const read = deferred<unknown>();
      reads.push(read);
      return read.promise;
    });
    const { page } = mount(request, "?tab=transcript&selector=meeting");
    await waitForSolid(() => expect(reads).toHaveLength(1));
    reads[0]!.resolve({ ...meetingPage, nextCursor: "more" });
    await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
    await waitForSolid(() => expect(reads).toHaveLength(2));
    reads[1]!.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Restricted" }));
    await waitForSolid(() => expect(page.textContent).toContain("Transcript access is restricted"));
    const expectHidden = () => {
      const reader = page.querySelector(".transcripts-reader")!;
      expect(reader.textContent).not.toContain(meetingEntry.title);
      expect(reader.textContent).not.toContain("Keep the reader quiet");
      expect(page.querySelector(".transcripts-reader__header")).toBeNull();
      expect(page.querySelector(".transcripts-summary")).toBeNull();
    };
    expectHidden();
    flush();
    expect(reads).toHaveLength(2);
    for (const error of [
      new GatewayRequestError({ code: "FORBIDDEN", message: "Still restricted" }),
      new Error("Temporary network failure"),
    ]) {
      const count = reads.length;
      button(page.querySelector(".transcripts-reader")!, "Retry").click();
      await waitForSolid(() => expect(reads).toHaveLength(count + 1));
      flush();
      expectHidden();
      expect(page.textContent).not.toContain(meetingEntry.title);
      expect(request).toHaveBeenLastCalledWith(
        "transcripts.get",
        expect.objectContaining({ selector: "meeting", cursor: undefined }),
        expect.anything(),
      );
      reads.at(-1)!.reject(error);
      await waitForSolid(() =>
        expect(page.querySelector(".transcripts-reader")?.getAttribute("aria-busy")).toBe("false"),
      );
      expect(page.textContent).toContain("Transcript access is restricted");
      flush();
      expectHidden();
    }
    button(page.querySelector(".transcripts-reader")!, "Retry").click();
    flush();
    reads.at(-1)!.resolve({ ...meetingPage, nextCursor: "fresh-more" });
    await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
    expect(page.querySelectorAll(".transcripts-utterances li")).toHaveLength(1);
    flush();
    expect(request).toHaveBeenLastCalledWith(
      "transcripts.get",
      expect.objectContaining({ cursor: "fresh-more" }),
      expect.anything(),
    );
    reads.at(-1)!.resolve({
      ...meetingPage,
      utterances: [{ sequence: 1, text: "Fresh second page" }],
      nextCursor: null,
    });
    await waitForSolid(() => expect(page.textContent).toContain("Fresh second page"));
    expect(page.querySelectorAll(".transcripts-utterances li")).toHaveLength(2);
  });

  it.each(["list", "export"])(
    "revokes cached reader data on an applicable %s denial and fences older sibling successes",
    async (deniedMethod) => {
      let recovered = false;
      const more = deferred<unknown>();
      const filtered = deferred<unknown>();
      const exported = deferred<unknown>();
      const createObjectURL = vi.fn();
      vi.stubGlobal(
        "URL",
        class extends URL {
          static override createObjectURL = createObjectURL;
        },
      );
      const blob = vi.spyOn(globalThis, "Blob");
      const request = vi.fn((method: string, params: { cursor?: string; query?: string }) => {
        if (method === "transcripts.export") {
          return exported.promise;
        }
        if (method === "transcripts.list") {
          return params.query
            ? filtered.promise
            : Promise.resolve({ sessions: [meetingEntry], nextCursor: null });
        }
        return params.cursor
          ? more.promise
          : Promise.resolve({ ...meetingPage, nextCursor: recovered ? null : "more" });
      });
      const { page } = mount(request, "?tab=transcript&selector=meeting");
      await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
      button(page, "Download Markdown").click();
      const filter = page.querySelector<HTMLInputElement>('input[name="query"]')!;
      filter.value = "filtered";
      filter.form!.dispatchEvent(new Event("submit", { cancelable: true }));
      await waitForSolid(() =>
        expect(request).toHaveBeenCalledWith(
          "transcripts.list",
          expect.objectContaining({ query: "filtered" }),
          expect.anything(),
        ),
      );
      (deniedMethod === "list" ? filtered : exported).reject(
        new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "missing scope: operator.read",
        }),
      );
      await waitForSolid(() =>
        expect(page.textContent).toContain("Transcript access is restricted"),
      );
      expect(page.textContent).not.toContain("Keep the reader quiet");
      expect(page.textContent).not.toContain(meetingEntry.title);
      more.resolve({ ...meetingPage, utterances: [{ sequence: 1, text: "Late private reader" }] });
      await more.promise;
      flush();
      expect(page.textContent).not.toContain("Late private reader");
      recovered = true;
      button(page.querySelector(".transcripts-reader")!, "Retry").click();
      await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
      expect(button(page, "Refresh").disabled).toBe(false);
      if (deniedMethod === "export") {
        filtered.resolve({
          sessions: [{ ...meetingEntry, title: "Late private list" }],
          nextCursor: null,
        });
      } else {
        exported.resolve({
          data: btoa("Late private export"),
          filename: "notes.md",
          mimeType: "text/markdown",
        });
      }
      await (deniedMethod === "export" ? filtered.promise : exported.promise);
      flush();
      expect(page.textContent).not.toContain("Late private");
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(blob).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(8);
      expect(button(page, "Refresh").disabled).toBe(false);
      request.mockImplementation(async (method: string) =>
        method === "transcripts.get"
          ? { ...meetingPage, nextCursor: null }
          : { sessions: [meetingEntry], nextCursor: null },
      );
      button(page, "Refresh").click();
      await waitForSolid(() =>
        expect(page.querySelector(".transcripts-list__entry")).not.toBeNull(),
      );
      await waitForSolid(() =>
        expect(page.querySelectorAll(".transcripts-utterances li")).toHaveLength(1),
      );
      expect(page.textContent).not.toContain("Transcript access is restricted");
    },
  );

  it.each(["text", "summary"] as const)(
    "recovers every speech page when retrying the %s tab after archive denial",
    async (tab) => {
      vi.useFakeTimers();
      const utterances = Array.from({ length: 51 }, (_, sequence) => ({
        sequence,
        text: `Meeting utterance ${sequence + 1}`,
      }));
      const detail = {
        ...meetingPage,
        session: { ...meetingEntry, utteranceCount: 51 },
      };
      const request = vi.fn(
        async (method: string, params: { includeUtterances?: boolean; cursor?: string }) => {
          if (method === "transcripts.export") {
            throw new GatewayRequestError({ code: "FORBIDDEN", message: "Restricted" });
          }
          if (method === "transcripts.list") {
            return { sessions: [detail.session], nextCursor: null };
          }
          return params.includeUtterances
            ? {
                ...detail,
                utterances: params.cursor ? utterances.slice(50) : utterances.slice(0, 50),
                nextCursor: params.cursor ? null : "after-50",
              }
            : { ...detail, utterances: undefined };
        },
      );
      const { page } = mount(
        request,
        tab === "text" ? "?tab=transcript&selector=meeting" : "?selector=meeting",
      );
      await vi.advanceTimersByTimeAsync(0);
      flush();
      expect(request).toHaveBeenCalledWith(
        "transcripts.get",
        expect.objectContaining({ cursor: "after-50", limit: 50 }),
        expect.anything(),
      );
      button(page, "Download Markdown").click();
      await vi.advanceTimersByTimeAsync(0);
      flush();
      const reader = page.querySelector(".transcripts-reader")!;
      expect(reader.textContent).toContain("Transcript access is restricted");
      const deniedCount = request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(request).toHaveBeenCalledTimes(deniedCount);

      const filter = page.querySelector<HTMLInputElement>('input[name="query"]')!;
      filter.value = "design";
      filter.dispatchEvent(new Event("input", { bubbles: true }));
      button(page, "Filter").click();
      await vi.advanceTimersByTimeAsync(0);
      flush();
      expect(page.querySelector(".transcripts-list__entry")).not.toBeNull();
      expect(reader.textContent).toContain("Transcript access is restricted");
      expect(reader.textContent).not.toContain("Meeting utterance");
      const recoveredListCount = request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(request).toHaveBeenCalledTimes(recoveredListCount);

      button(reader, "Retry").click();
      await vi.advanceTimersByTimeAsync(0);
      flush();
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      flush();
      selectTab(page, "text");
      flush();
      expect(
        [...reader.querySelectorAll(".transcripts-utterances p")].map((entry) => entry.textContent),
      ).toEqual(utterances.map((entry) => entry.text));
      expect(page.textContent).not.toContain("Transcript access is restricted");
    },
  );

  it.each([
    ["speech", "selection"],
    ["summary", "client"],
    ["summary", "epoch"],
    ["speech", "same-args retry"],
  ])(
    "ignores a denied %s request retired by %s without poisoning the new reader",
    async (readKind, replacement) => {
      const old = deferred<unknown>();
      let readCount = 0;
      const request = vi.fn((method: string, params: { includeUtterances?: boolean }) => {
        if (method === "transcripts.list") {
          return Promise.resolve({ sessions: [], nextCursor: null });
        }
        if (Boolean(params.includeUtterances) !== (readKind === "speech")) {
          return Promise.resolve(meetingPage);
        }
        return ++readCount === 1 ? old.promise : Promise.resolve(meetingPage);
      });
      const { page, setSearch, snapshot, notify } = mount(request, "?tab=transcript&selector=old");
      await waitForSolid(() => expect(readCount).toBe(1));
      if (replacement === "selection") {
        setSearch("?tab=transcript&selector=new");
      } else if (replacement === "client") {
        snapshot.client = { request } as unknown as GatewayBrowserClient;
        notify();
      } else if (replacement === "epoch") {
        snapshot.hello = {
          ...snapshot.hello,
          auth: { role: "operator", scopes: ["operator.admin"] },
        } as ApplicationGatewaySnapshot["hello"];
        notify();
      } else {
        await waitForSolid(() => expect(button(page, "Refresh").disabled).toBe(false));
        button(page, "Refresh").click();
      }
      await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
      old.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Old denial" }));
      await old.promise.catch(() => {});
      flush();
      expect(page.textContent).toContain("Keep the reader quiet");
      expect(page.textContent).not.toContain("Transcript access is restricted");
    },
  );

  it("retains reader pages across a transient pagination error and retries the same cursor", async () => {
    const more = deferred<unknown>();
    const request = vi.fn((method: string, params: { cursor?: string }) => {
      if (method === "transcripts.list") {
        return Promise.resolve({ sessions: [], nextCursor: null });
      }
      return params.cursor ? more.promise : Promise.resolve({ ...meetingPage, nextCursor: "more" });
    });
    const { page } = mount(request, "?tab=transcript&selector=meeting");
    await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith(
        "transcripts.get",
        expect.objectContaining({ cursor: "more" }),
        expect.anything(),
      ),
    );
    more.reject(new Error("Temporary network failure"));
    await waitForSolid(() => expect(page.textContent).toContain("Temporary network failure"));
    expect(page.textContent).toContain("Keep the reader quiet");
    const retry = deferred<unknown>();
    request.mockImplementation(() => retry.promise);
    button(page, "Retry").click();
    flush();
    expect(page.textContent).toContain("Keep the reader quiet");
    expect(request).toHaveBeenLastCalledWith(
      "transcripts.get",
      expect.objectContaining({ cursor: "more" }),
      expect.anything(),
    );
    retry.resolve({
      ...meetingPage,
      utterances: [{ sequence: 1, text: "Complete second page" }],
      nextCursor: null,
    });
    await waitForSolid(() => expect(page.textContent).toContain("Complete second page"));
    expect(page.querySelectorAll(".transcripts-utterances li")).toHaveLength(2);
  });

  it.each(["success", "denial"])(
    "ignores an export %s after the selected transcript changes",
    async (outcome) => {
      const pending = deferred<unknown>();
      const createObjectURL = vi.fn(() => "blob:transcript");
      const OriginalURL = URL;
      vi.stubGlobal(
        "URL",
        class extends OriginalURL {
          static override createObjectURL = createObjectURL;
          static override revokeObjectURL = vi.fn();
        },
      );
      const request = vi.fn((method: string) => {
        if (method === "transcripts.export") {
          return pending.promise;
        }
        return Promise.resolve(
          method === "transcripts.list" ? { sessions: [], nextCursor: null } : meetingPage,
        );
      });
      const { page, setSearch } = mount(
        request,
        `?tab=transcript&selector=${encodeURIComponent(meetingEntry.selector)}`,
      );
      await waitForSolid(() => expect(page.textContent).toContain("Keep the reader quiet"));
      button(page, "Download Markdown").click();
      await waitForSolid(() => expect(page.textContent).toContain("Preparing download"));
      setSearch("?tab=transcript&selector=another");
      flush();
      if (outcome === "denial") {
        pending.reject(
          new GatewayRequestError({ code: "FORBIDDEN", message: "Old export denial" }),
        );
      } else {
        pending.resolve({
          selector: meetingEntry.selector,
          filename: "notes.md",
          mimeType: "text/markdown",
          encoding: "base64",
          data: btoa("Private old text"),
          sizeBytes: 16,
        });
      }
      await pending.promise.catch(() => {});
      flush();
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(page.textContent).not.toContain("Transcript access is restricted");
    },
  );
});
