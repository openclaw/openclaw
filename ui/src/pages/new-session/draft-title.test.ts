import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { bindUiTimeouts } from "../../lib/ui-timeouts.ts";
import { createDraftTitleFixture } from "./draft-title.test-support.ts";

it.each([
  [undefined, 20_000],
  [250, 5_250],
  [90_000, 95_000],
  [2_147_483_647, 2_147_483_647],
])("keeps transport grace around a %s ms title-model deadline", async (configured, expected) => {
  const { edit, request } = fixture();
  edit();
  const unbind = bindUiTimeouts((key) => (key === "session-title" ? configured : undefined));
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(request).toHaveBeenCalledWith("sessions.title.prepare", expect.any(Object), {
      timeoutMs: expected,
      ...(configured === undefined && { defaultTimeout: true }),
    });
  } finally {
    unbind();
  }
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  sessionStorage.clear();
  localStorage.clear();
});

function fixture(pending = false) {
  const result = createDeferred<{ title: string }>();
  const prepare = vi.fn().mockResolvedValue({ title: "Prepared" });
  if (pending) {
    prepare.mockImplementationOnce(() => result.promise);
  }
  const draft = createDraftTitleFixture(prepare);
  const edit = (message = "repair the sidebar naming") => {
    draft.flow.setMessage(message);
    draft.synchronizeTitles();
  };
  return { ...draft, prepare, edit, finish: result.resolve };
}

it.each(["edits", "composition"])("debounces %s without polling", async (change) => {
  const { edit, prepare, titles } = fixture();
  edit();
  await vi.advanceTimersByTimeAsync(900);
  if (change === "edits") {
    edit("repair sidebar naming and previews");
    await vi.advanceTimersByTimeAsync(900);
    expect(prepare).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    edit(" repair sidebar naming and previews ");
    await vi.advanceTimersByTimeAsync(30_000);
  } else {
    titles.setComposing(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prepare).not.toHaveBeenCalled();
    titles.setComposing(false);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(prepare).toHaveBeenCalledOnce();
  expect(titles.takePreparedTitle()).toBe("Prepared");
});

it.each(["edited", "disposed"])("discards a pending title when %s", async (change) => {
  const { edit, prepare, titles, disposeTitles, finish } = fixture(true);
  edit();
  await vi.advanceTimersByTimeAsync(1_000);
  if (change === "disposed") {
    disposeTitles();
  } else {
    edit("change the topic to reconnect recovery");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prepare).toHaveBeenCalledOnce();
  }
  finish({ title: "Old draft" });
  await vi.advanceTimersByTimeAsync(change === "disposed" ? 5_000 : 0);
  expect(prepare).toHaveBeenCalledTimes(change === "disposed" ? 1 : 2);
  expect(titles.takePreparedTitle()).toBe(change === "disposed" ? undefined : "Prepared");
});

it("does not retry failures until the draft changes", async () => {
  const { edit, prepare, titles, synchronizeTitles } = fixture();
  prepare.mockRejectedValueOnce(new Error("provider unavailable"));
  edit();
  await vi.advanceTimersByTimeAsync(1_000);
  synchronizeTitles();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(prepare).toHaveBeenCalledOnce();
  expect(titles.takePreparedTitle()).toBeUndefined();
});

it.each([
  ["Plan the release", false],
  ["Plan the next release", true],
  [`[Please review the release notes](https://example.test/${"x".repeat(1_100)})`, false],
  [`https://example.test/${"x".repeat(1_100)} review this`, true],
] as const)("classifies the full draft before capping %s", async (message, infer) => {
  const { edit, prepare, titles } = fixture();
  edit(message);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(prepare).toHaveBeenCalledTimes(infer ? 1 : 0);
  if (infer) {
    expect(prepare).toHaveBeenCalledWith(
      "sessions.title.prepare",
      expect.objectContaining({ message: message.slice(0, 1_000) }),
    );
  }
  expect(titles.takePreparedTitle()).toBe(infer ? "Prepared" : undefined);
});
