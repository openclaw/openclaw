import { afterEach, expect, it, vi } from "vitest";
import type { AccessHost } from "./access-host.ts";
import { observePeople } from "./people-refresh.ts";

afterEach(() => vi.useRealTimers());

function observe() {
  vi.useFakeTimers();
  let emit: (payload: unknown) => void = () => {};
  const host = {
    connection: { connected: true, revision: 1, client: {}, canAdmin: true },
    signal: new AbortController().signal,
    subscribe: () => () => {},
    onEvent: (_event: string, listener: (payload: unknown) => void) => {
      emit = listener;
      return () => {};
    },
  } as unknown as AccessHost;
  const read = vi.fn(async () => {});
  const observer = observePeople(host, read, () => {});
  return { read, observer, emit: (payload: unknown) => emit(payload) };
}

it("shows a change to people on time while the Gateway is busy", async () => {
  const { read, observer, emit } = observe();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  emit({ activityOnly: true });
  await vi.advanceTimersByTimeAsync(200);
  emit({});
  await vi.advanceTimersByTimeAsync(200);
  emit({ activityOnly: true });
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(50);
  expect(read).toHaveBeenCalledTimes(2);
  observer.dispose();
});

it("waits for a pause before refreshing for activity alone", async () => {
  const { read, observer, emit } = observe();
  await vi.advanceTimersByTimeAsync(0);
  for (let index = 0; index < 5; index++) {
    emit({ activityOnly: true });
    await vi.advanceTimersByTimeAsync(200);
  }
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(50);
  expect(read).toHaveBeenCalledTimes(2);
  observer.dispose();
});

it("shows a change that arrives during a slow refresh while the Gateway is busy", async () => {
  const { read, observer, emit } = observe();
  const slow = Promise.withResolvers<void>();
  read.mockReturnValueOnce(slow.promise);
  void observer.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  emit({});
  for (let index = 0; index < 3; index++) {
    await vi.advanceTimersByTimeAsync(200);
    emit({ activityOnly: true });
  }
  expect(read).toHaveBeenCalledTimes(2);
  slow.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(3);
  observer.dispose();
});
