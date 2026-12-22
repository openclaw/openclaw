import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { showToast } from "../../lib/toast.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { meetingEntry } from "../../test-helpers/transcripts.test-support.ts";
import { button, meetingPage, mount } from "./meetings-page.test-support.tsx";

vi.mock(import("../../lib/toast.ts"), async (actual) => ({
  ...(await actual()),
  showToast: vi.fn(),
}));

const waitForText = (page: Element, text: string) =>
  waitForSolid(() => expect(page.textContent).toContain(text));
const exported = (filename: string, text = "") => ({
  data: btoa(text),
  filename,
  mimeType: "text/markdown",
});
function requestFor(exportRequest: (selector?: string) => Promise<unknown>) {
  return vi.fn((method: string, params: { selector?: string }) => {
    if (method === "transcripts.export") {
      return exportRequest(params.selector);
    }
    if (method === "transcripts.list") {
      return Promise.resolve({ sessions: [], nextCursor: null });
    }
    return Promise.resolve({
      ...meetingPage,
      session: { ...meetingEntry, title: `Meeting ${params.selector}` },
    });
  });
}
function captureDownloads() {
  const createObjectURL = vi.fn(() => "blob:notes");
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = createObjectURL;
      static override revokeObjectURL = vi.fn();
    },
  );
  const downloads: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push(this.download);
  });
  return { downloads, createObjectURL };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(showToast).mockClear();
});

useMockCleanup({ clearBody: true, realTimers: true, unstubGlobals: true });

it.each(["success", "denial"])(
  "ignores an export %s after the selected transcript changes",
  async (outcome) => {
    const pending = deferred<unknown>();
    const { createObjectURL } = captureDownloads();
    const { page, setSearch } = mount(
      requestFor(() => pending.promise),
      `?tab=transcript&selector=${encodeURIComponent(meetingEntry.selector)}`,
    );
    await waitForText(page, "Keep the reader quiet");
    button(page, "Download Markdown").click();
    await waitForText(page, "Preparing download");
    setSearch("?tab=transcript&selector=another");
    flush();
    if (outcome === "denial") {
      pending.reject(new GatewayRequestError({ code: "FORBIDDEN", message: "Old export denial" }));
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

it("finishes a replacement download while a cancelled export remains unresolved", async () => {
  const retired = deferred<unknown>();
  const replacement = deferred<unknown>();
  const request = requestFor((selector) =>
    selector === "old" ? retired.promise : replacement.promise,
  );
  const { downloads } = captureDownloads();
  const { page, setSearch } = mount(request, "?selector=old");
  await waitForText(page, "Meeting old");
  button(page, "Download Markdown").click();
  await waitForText(page, "Preparing download");
  setSearch("?selector=new");
  await waitForText(page, "Meeting new");
  await waitForSolid(() => expect(button(page, "Download Markdown").disabled).toBe(false));
  button(page, "Download Markdown").click();
  await waitForText(page, "Preparing download");
  replacement.resolve(exported("current.md", "Current meeting notes"));
  await waitForText(page, "Download started");
  expect(downloads).toEqual(["current.md"]);
  retired.resolve(exported("retired.md", "Retired meeting notes"));
  await retired.promise;
  flush();
  expect(downloads).toEqual(["current.md"]);
  expect(page.textContent).toContain("Download started");
});

it("keeps export retries and tab navigation responsive without replacing notes or controls", async () => {
  const failed = deferred<unknown>();
  const retry = deferred<unknown>();
  let exports = 0;
  const request = requestFor(() => (++exports === 1 ? failed.promise : retry.promise));
  const { downloads } = captureDownloads();
  const { page, unmount } = mount(request, "?selector=meeting");
  try {
    await waitForText(page, "Reader layout discussed.");
    const control = button(page, "Download Markdown");
    const notes = page.querySelector(".meetings-notes");
    control.click();
    failed.reject(new Error("Export unavailable"));
    await waitForSolid(() =>
      expect(showToast).toHaveBeenCalledExactlyOnceWith({
        severity: "error",
        message: expect.stringContaining("Couldn’t download the transcript."),
      }),
    );
    expect(page.querySelector(".transcripts-reader__header [role=alert]")).toBeNull();
    expect(page.textContent).not.toContain("Download started");
    expect(button(page, "Download Markdown")).toBe(control);
    await waitForSolid(() => expect(control.disabled).toBe(false));
    control.click();
    await waitForText(page, "Preparing download");
    expect(page.querySelector(".meetings-notes")).toBe(notes);
    expect(button(page, "Download Markdown")).toBe(control);
    await waitForSolid(() => expect(control.disabled).toBe(true));
    for (const label of ["Transcript", "Summary"]) {
      const tab = button(page, label);
      tab.click();
      await waitForSolid(() => expect(tab.ariaSelected).toBe("true"));
      expect(control.disabled).toBe(true);
    }
    retry.resolve(exported("retry.md", "Saved notes"));
    await waitForText(page, "Download started");
    expect(control.disabled).toBe(false);
    expect(downloads).toEqual(["retry.md"]);
  } finally {
    unmount();
    retry.resolve(exported("retry.md"));
  }
});
