import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { createDraftTitleFixture } from "./draft-title.test-support.ts";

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

it("retains a prepared title when edits only change text beyond the request cap", async () => {
  const { edit, prepare, titles } = fixture();
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(1_000);
  edit(`${opening} and the desktop app`);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(prepare).toHaveBeenCalledOnce();
  expect(titles.takePreparedTitle()).toBe("Prepared");
});

it.each(["empty", "failure"])("retries a %s title after a later tail edit", async (outcome) => {
  const { edit, prepare, titles, synchronizeTitles } = fixture();
  if (outcome === "empty") {
    prepare.mockResolvedValueOnce({ title: "" });
  } else {
    prepare.mockRejectedValueOnce(new Error("provider unavailable"));
  }
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(1_000);
  synchronizeTitles();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(prepare).toHaveBeenCalledOnce();
  edit(`${opening} more details`);
  await vi.advanceTimersByTimeAsync(999);
  expect(prepare).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(titles.takePreparedTitle()).toBe("Prepared");
});

it("retries an empty in-flight title only if the draft changed while waiting", async () => {
  const { edit, prepare, titles, finish } = fixture(true);
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(1_000);
  edit(`${opening} more details`);
  await vi.advanceTimersByTimeAsync(600);
  finish({ title: "" });
  await vi.advanceTimersByTimeAsync(399);
  expect(prepare).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(titles.takePreparedTitle()).toBe("Prepared");
});

it("cancels an empty-result retry when the draft switches to incognito", async () => {
  const { edit, flow, prepare, finish, synchronizeTitles } = fixture(true);
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(1_000);
  edit(`${opening} more details`);
  flow.setVisibility("incognito");
  synchronizeTitles();
  finish({ title: "" });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(prepare).toHaveBeenCalledOnce();
});

it("waits a full idle second after tail edits before sending the first request", async () => {
  const { edit, prepare } = fixture();
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(600);
  edit(`${opening} and the desktop app`);
  await vi.advanceTimersByTimeAsync(400);
  expect(prepare).not.toHaveBeenCalled();
  edit(opening);
  await vi.advanceTimersByTimeAsync(999);
  expect(prepare).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(prepare).toHaveBeenCalledOnce();
});

it("does not send a pending long draft after switching to incognito", async () => {
  const { edit, flow, prepare, synchronizeTitles } = fixture();
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(600);
  edit(`${opening} and the desktop app`);
  await vi.advanceTimersByTimeAsync(400);
  flow.setVisibility("incognito");
  synchronizeTitles();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(prepare).not.toHaveBeenCalled();
});

it("keeps an in-flight title when edits do not alter the capped request", async () => {
  const { edit, prepare, titles, finish } = fixture(true);
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(1_000);
  edit(`${opening} and the desktop app`);
  finish({ title: "Pending title" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(prepare).toHaveBeenCalledOnce();
  expect(titles.takePreparedTitle()).toBe("Pending title");
});

it("prepares a new title when the capped text changes", async () => {
  const { edit, prepare, titles } = fixture();
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(1_000);
  edit(`Check ${opening}`);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(titles.takePreparedTitle()).toBe("Prepared");
});

it("does not suppress a later distinct draft after taking the prepared title", async () => {
  const { edit, prepare, titles } = fixture();
  const opening = "review the release checklist ".repeat(40);
  edit(opening);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(titles.takePreparedTitle()).toBe("Prepared");
  edit(`${opening} and the desktop app`);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(titles.takePreparedTitle()).toBe("Prepared");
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
