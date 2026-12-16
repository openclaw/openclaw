import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { createDeferredCore } from "../shared/deferred.js";
import { projectSessionDisplayMessage } from "./session-display-projection.js";
import { resolveSessionTitleLinks } from "./session-title-links.js";

vi.mock(import("../infra/net/fetch-guard.js"), async (original) => ({
  ...(await original()),
  fetchWithSsrFGuard: vi.fn(),
}));
const fetchSubject = vi.mocked(fetchWithSsrFGuard);
const issue = "https://github.com/Org/re.po/issues/17";
const pull = "https://github.com/org/re.po/pull/18";
function result(response: Response) {
  return { response, finalUrl: "", release: vi.fn(async () => {}) };
}

afterEach(() => {
  fetchSubject.mockReset();
  vi.restoreAllMocks();
});

describe("resolveSessionTitleLinks", () => {
  it("reads only the first two distinct public subjects concurrently in message order", async () => {
    const first = result(
      Response.json({ title: "a".repeat(299) + "🦞", body: "b".repeat(1199) + "🦞" }),
    );
    const second = result(
      Response.json({ title: 'Fix "chat"', body: null, html_url: "https://other.test" }),
    );
    const pending = createDeferredCore<typeof first>();
    fetchSubject.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(second);
    const reading = resolveSessionTitleLinks(
      `[issue](${issue}?secret=123#note) ${issue.toLowerCase()}. ${pull}，继续 https://github.com/o/r/issues/19`,
    );
    expect(fetchSubject.mock.calls.map(([request]) => request.url)).toEqual([
      "https://api.github.com/repos/org/re.po/issues/17",
      "https://api.github.com/repos/org/re.po/issues/18",
    ]);
    for (const [request] of fetchSubject.mock.calls) {
      expect(request.maxRedirects).toBe(0);
      expect(request.init).toEqual({
        credentials: "omit",
        headers: { Accept: "application/vnd.github+json" },
      });
    }
    pending.resolve(first);
    expect(await reading).toBe(
      `${issue}\n${JSON.stringify({ title: "a".repeat(299), body: "b".repeat(1199) })}\n\n${pull}\n${JSON.stringify({ title: 'Fix "chat"', body: "" })}`,
    );
    expect(first.release).toHaveBeenCalledOnce();
    expect(second.release).toHaveBeenCalledOnce();
  });

  it("ignores unrelated, noncanonical and nested URLs", async () => {
    expect(
      await resolveSessionTitleLinks(
        [
          "http://github.com/o/r/issues/1",
          "https://github.com.example.org/o/r/issues/1",
          "https://user:password@github.com/o/r/pull/1",
          "https://github.com/o/../issues/1",
          "https://github.com/o/r/pull/1/files",
          "https://github.com/o/r/issues/1abc",
          `https://other.test/?next=${issue}`,
          "https://github.com/o/r/discussions/1",
        ].join(" "),
      ),
    ).toBeUndefined();
    expect(fetchSubject).not.toHaveBeenCalled();
  });

  it("never resolves the partial number in a truncated transcript preview", async () => {
    const prefix = "x".repeat(236 - issue.length) + " ";
    const preview = projectSessionDisplayMessage(
      { role: "user", content: `${prefix}${issue}123 for context` },
      { maxChars: 240 },
    );
    expect(preview?.text).toBe(`${prefix}${issue}...`);
    expect(await resolveSessionTitleLinks(preview?.text ?? "")).toBeUndefined();
    expect(fetchSubject).not.toHaveBeenCalled();
  });

  it("drops failed or oversized reads, still releasing responses", async () => {
    const missing = result(new Response(null, { status: 404 }));
    const huge = result(Response.json({ title: "x", body: "z".repeat(300_000) }));
    fetchSubject.mockResolvedValueOnce(missing).mockResolvedValueOnce(huge);
    expect(await resolveSessionTitleLinks(`${issue} ${pull}`)).toBeUndefined();
    expect(missing.release).toHaveBeenCalledOnce();
    expect(huge.release).toHaveBeenCalledOnce();
  });

  it("keeps completed context at the shared deadline even when a request stalls", async () => {
    const timeout = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const completed = result(Response.json({ title: "Ready" }));
    fetchSubject.mockResolvedValueOnce(completed).mockReturnValueOnce(new Promise(() => {}));
    const reading = resolveSessionTitleLinks(`${issue} ${pull}`);
    await vi.waitFor(() => expect(completed.release).toHaveBeenCalledOnce());
    expect(timer).toHaveBeenCalledWith(3000);
    timeout.abort();
    expect(await reading).toBe(`${issue}\n{"title":"Ready","body":""}`);
  });

  it("honors cancellation before and during lookup", async () => {
    const controller = new AbortController();
    fetchSubject.mockReturnValueOnce(new Promise(() => {}));
    const reading = resolveSessionTitleLinks(issue, controller.signal);
    controller.abort();
    expect(await reading).toBeUndefined();
    expect(fetchSubject.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(await resolveSessionTitleLinks(issue, controller.signal)).toBeUndefined();
    expect(fetchSubject).toHaveBeenCalledOnce();
  });
});
