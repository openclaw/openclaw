import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { i18n } from "../../i18n/index.ts";
import { mockDocumentVisibility } from "../../test-helpers/mock-cleanup.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createLogbook } from "./logbook-state.ts";
import { Logbook } from "./logbook-view.tsx";
import { logbookClient, logbookStatus, logbookTimeline } from "./logbook.test-support.ts";
const neverRetired = new Promise<void>(() => {});

function mountLogbook(request: Parameters<typeof logbookClient>[0]) {
  return mountSolid(() => (
    <Logbook initialClient={logbookClient(request)} getRetired={() => neverRetired} />
  ));
}

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

function dayResponse(method: string, day: string, title: string) {
  return method === "logbook.status" ? logbookStatus(day) : logbookTimeline(day, [{ title }], 1);
}

function timedTimeline(day: string, card: { title: string } | { detail: string }) {
  const startMs = Date.UTC(2026, 0, 2, 0, 30);
  const endMs = Date.UTC(2026, 0, 2, 1, 30);
  return logbookTimeline(day, [{ ...card, startMs, endMs }]);
}

afterEach(() => {
  cleanupSolid();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("shows a pinned day before capture status while retaining the capture timezone", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T12:00:00Z"));
  const status = logbookStatus("2026-01-02", { timeZone: "America/Los_Angeles" });
  const pending = createDeferred<typeof status>();
  let statusReads = 0;
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === "logbook.status") {
      return statusReads++ === 0 ? status : pending.promise;
    }
    if (method === "logbook.timeline") {
      const day = (params as { day: string }).day;
      const title = day === "2026-01-01" ? "Historical card" : "Current card";
      return timedTimeline(day, { title });
    }
    throw new Error("Unexpected method: " + method);
  });
  const mounted = mountLogbook(request);
  await waitForSolid(() => expect(mounted.container.textContent).toContain("Current card"));
  mounted.getByRole("button", { name: "Previous day" }).click();
  try {
    await waitForSolid(() => expect(mounted.container.textContent).toContain("Historical card"));
    expect(mounted.container.querySelector(".logbook-card__time")?.textContent).toContain(
      "04:30 PM",
    );
  } finally {
    pending.resolve({ ...status, nodeName: "Settled capture host" });
  }
  await waitForSolid(() => expect(mounted.container.textContent).toContain("Settled capture host"));
  for (const method of ["logbook.status", "logbook.timeline"]) {
    expect(request.mock.calls.filter(([called]) => called === method)).toHaveLength(2);
  }
});

it("renders timeline clocks in the capture host timezone and preserves detail text", async () => {
  vi.spyOn(i18n, "getLocale").mockReturnValue("en");
  const day = "2026-01-01";
  const status = logbookStatus(day, { timeZone: "America/Los_Angeles" });
  const timeline = timedTimeline(day, { detail: "  API_TOKEN = computeToken()  " });
  const request = vi.fn(async (method: string) =>
    structuredClone(method === "logbook.status" ? status : timeline),
  );
  const { container } = mountLogbook(request);
  await waitForSolid(() => expect(container.querySelector(".logbook-card__header")).not.toBeNull());
  container.querySelector<HTMLButtonElement>(".logbook-card__header")!.click();
  flush();

  expect(container.querySelector(".logbook-card__time")?.textContent?.trim()).toBe(
    "04:30 PM–05:30 PM",
  );
  expect(container.querySelector(".logbook-card__duration")?.textContent?.trim()).toBe("1h");
  expect(container.querySelector(".logbook-card__detail")?.textContent).toBe(
    "API_TOKEN = computeToken()",
  );
});

it("keeps action focus and capture toggle state current across refreshes", async () => {
  vi.useFakeTimers();
  const day = "2026-01-01";
  let serverStatus = logbookStatus(day, { captureEnabled: false, todayCards: 0 });
  const timeline = logbookTimeline(day);
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === "logbook.capture.set") {
      serverStatus = { ...serverStatus, capturePaused: (params as { paused: boolean }).paused };
      return serverStatus;
    }
    if (method === "logbook.status") {
      return serverStatus;
    }
    if (method === "logbook.timeline") {
      return timeline;
    }
    throw new Error(`Unexpected Logbook request: ${method}`);
  });
  const view = mountLogbook(request);
  await waitForSolid(() =>
    expect(view.queryByRole("button", { name: "Pause capture" })).not.toBeNull(),
  );
  const toggle = view.getByRole("button", { name: "Pause capture" }) as HTMLButtonElement;
  expect(toggle.disabled).toBe(true);
  const analyze = view.getByRole("button", { name: "Analyze now" });
  analyze.focus();

  serverStatus = { ...serverStatus, captureEnabled: true };
  await advance(30_000);
  expect(view.getByRole("button", { name: "Pause capture" })).toBe(toggle);
  expect(toggle.disabled).toBe(false);
  expect(document.activeElement).toBe(analyze);

  for (const paused of [true, false]) {
    toggle.click();
    await advance();
    expect(view.getByRole("button", { name: paused ? "Resume capture" : "Pause capture" })).toBe(
      toggle,
    );
    expect(toggle.disabled).toBe(false);
  }

  serverStatus = { ...serverStatus, captureEnabled: false };
  await advance(30_000);
  expect(toggle.disabled).toBe(true);
});

it("admits Today once and keeps its pending cue through the current-day timeline read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 6, 4, 12));
  const today = "2026-07-04";
  const past = "2026-07-03";
  const pastTimeline = logbookTimeline(past, [{ title: "Past card" }]);
  const todayTimeline = logbookTimeline(today, [{ title: "Today card" }]);
  const pendingPast = createDeferred<typeof pastTimeline>();
  const pendingToday = createDeferred<typeof todayTimeline>();
  let returning = false;
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === "logbook.status") {
      return logbookStatus(today);
    }
    const { day } = params as { day: string };
    if (day === past) {
      return returning ? pendingPast.promise : pastTimeline;
    }
    return returning ? pendingToday.promise : todayTimeline;
  });
  const view = mountLogbook(request);
  await waitForSolid(() => expect(view.container.textContent).toContain("Today card"));
  view.getByRole("button", { name: "Previous day" }).click();
  await waitForSolid(() => expect(view.container.textContent).toContain("Past card"));

  request.mockClear();
  returning = true;
  const button = view.getByRole("button", { name: "Today" });
  button.click();
  button.click();
  expect(request.mock.calls).toEqual([
    ["logbook.status", {}],
    ["logbook.timeline", { day: past }],
  ]);
  await waitForSolid(() => expect(button.getAttribute("aria-busy")).toBe("true"));
  expect(button).toHaveProperty("disabled", true);

  pendingPast.resolve(pastTimeline);
  await waitForSolid(() =>
    expect(request).toHaveBeenLastCalledWith("logbook.timeline", { day: today }),
  );
  expect(view.getByRole("button", { name: "Today" })).toBe(button);
  expect(button).toHaveProperty("disabled", true);
  pendingToday.resolve(todayTimeline);
  await waitForSolid(() => expect(view.container.textContent).toContain("Today card"));
  expect(view.queryByRole("button", { name: "Today" })).toBeNull();
});

function pendingRefresh(title?: string) {
  const pending = createDeferred<string>();
  const first = new Set(["logbook.status", "logbook.timeline"]);
  const request = vi.fn(async (method: string) => {
    if (method === "logbook.analyze.now") {
      return { started: true };
    }
    const current = first.delete(method) ? await pending.promise : title;
    if (current === undefined) {
      throw new Error(`Unexpected refresh request: ${method}`);
    }
    return dayResponse(method, "2026-07-04", current);
  });
  return { request, resolve: pending.resolve };
}

describe("Logbook request ownership", () => {
  const disposals: Array<() => void> = [];
  const createModel = (request: Parameters<typeof logbookClient>[0]) => {
    const model = createRoot((dispose) => {
      disposals.push(dispose);
      return Object.assign(createLogbook(logbookClient(request)), { dispose });
    });
    flush();
    return model;
  };
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 6, 4, 12).getTime() });
  });

  afterEach(() => disposals.splice(0).forEach((dispose) => dispose()));

  it("allows a new day and a new Today request to supersede a held Today request", async () => {
    const today = "2026-07-04";
    const firstDay = "2026-07-03";
    const secondDay = "2026-07-02";
    const pendingFirst = createDeferred<ReturnType<typeof logbookTimeline>>();
    const pendingSecond = createDeferred<ReturnType<typeof logbookTimeline>>();
    let heldDay: string | undefined;
    const request = vi.fn(async (method: string, params: unknown) => {
      if (method === "logbook.status") {
        return logbookStatus(today);
      }
      const { day } = params as { day: string };
      if (day === heldDay) {
        return (day === firstDay ? pendingFirst : pendingSecond).promise;
      }
      return logbookTimeline(day);
    });
    const model = createModel(request);
    await model.load({ day: firstDay });
    heldDay = firstDay;
    const first = model.load({ today: true });
    request.mockClear();
    await advance(30_000);
    expect(request).not.toHaveBeenCalled();

    await model.load({ day: secondDay });
    heldDay = secondDay;
    const second = model.load({ today: true });
    pendingFirst.resolve(logbookTimeline(firstDay));
    await first;
    expect(model.state.todayPending).toBe(true);
    expect(model.state.day).toBe(secondDay);
    expect(model.state.timeline?.day).toBe(secondDay);

    pendingSecond.resolve(logbookTimeline(secondDay));
    await second;
    expect(model.state.timeline?.day).toBe(today);
    expect(model.state.todayPending).toBe(false);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "retires Ask on date change (return to original=%s, old reply refused=%s)",
    async (back, refuse) => {
      const today = "2026-07-04";
      const previous = "2026-07-03";
      const old = createDeferred<{ answer: string }>();
      const fresh = createDeferred<{ answer: string }>();
      const request = vi.fn((method: string, params: unknown) => {
        if (method !== "logbook.ask") {
          return Promise.resolve(dayResponse(method, today, "Selected timeline"));
        }
        return (params as { question: string }).question === "Original question"
          ? old.promise
          : fresh.promise;
      });
      const model = createModel(request);
      await model.load();
      const retired = model.ask("Original question");
      await model.load({ day: previous });
      if (back) {
        await model.load({ day: today });
      }
      const current = model.ask("Current question");
      expect(current).toBeDefined();
      expect(model.ask("Duplicate question")).toBeUndefined();
      expect(request.mock.calls.filter(([method]) => method === "logbook.ask")).toEqual([
        ["logbook.ask", { day: today, question: "Original question" }],
        ["logbook.ask", { day: back ? today : previous, question: "Current question" }],
      ]);
      if (refuse) {
        old.reject(new Error("Retired refusal"));
      } else {
        old.resolve({ answer: "Retired answer" });
      }
      await retired;
      expect(model.state.askLoading).toBe(true);
      expect(model.state.error).toBeNull();
      expect(model.state.askAnswer).toBeNull();
      fresh.resolve({ answer: "Current answer" });
      await current;
      expect(model.state.askLoading).toBe(false);
      expect(model.state.askAnswer).toBe("Current answer");
    },
  );

  it("does not poll from a render discarded before settlement", () => {
    const request = vi.fn(async () => null);
    const dispose = createRoot((disposeRoot) => {
      disposals.push(disposeRoot);
      createLogbook(logbookClient(request));
      return disposeRoot;
    });
    vi.advanceTimersByTime(30_000);
    expect(request).not.toHaveBeenCalled();
    dispose();
    vi.advanceTimersByTime(30_000);
    expect(request).not.toHaveBeenCalled();
  });

  it("pauses background reads while hidden and catches up once on return", async () => {
    const show = mockDocumentVisibility("hidden");
    const request = vi.fn(async (method: string) =>
      method === "logbook.analyze.now"
        ? { started: true }
        : dayResponse(method, "2026-07-04", "Current timeline"),
    );
    const model = createModel(request);
    await advance(90_000);
    expect(request).not.toHaveBeenCalled();

    show("visible");
    await advance();
    expect(request).toHaveBeenCalledTimes(2);
    show("visible");
    await advance();
    expect(request).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(request).toHaveBeenCalledTimes(4);

    show("hidden");
    await advance(90_000);
    expect(request).toHaveBeenCalledTimes(4);
    await model.analyze();
    await advance();
    expect(request).toHaveBeenCalledTimes(7);
    expect(model.state.timeline?.cards[0]?.title).toBe("Current timeline");

    model.dispose();
    show("visible");
    await advance(30_000);
    expect(request).toHaveBeenCalledTimes(7);
  });

  it.each(["analysis", "queued analysis", "disposed"] as const)(
    "serializes %s refreshes and admits only live results",
    async (mode) => {
      const { request, resolve } = pendingRefresh(mode === "disposed" ? undefined : "Resumed poll");
      const model = createModel(request);
      const state = model.state;
      if (mode !== "analysis") {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(request).toHaveBeenCalledTimes(2);
      }
      const analysis = model.analyze();
      expect(state.analysisPending).toBe(true);
      await model.analyze();
      await analysis;
      expect(state.analysisPending).toBe(false);
      expect(request).toHaveBeenCalledTimes(3);
      if (mode === "disposed") {
        model.dispose();
      }
      await vi.advanceTimersByTimeAsync(mode === "analysis" ? 60_000 : 0);
      expect(request).toHaveBeenCalledTimes(3);
      resolve("First refresh");
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "disposed") {
        expect(request).toHaveBeenCalledTimes(3);
        expect(state.timeline).toBeNull();
        return;
      }
      if (mode !== "queued analysis") {
        expect(state.timeline?.cards[0]?.title).toBe("First refresh");
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(request).toHaveBeenCalledTimes(5);
      expect(state.timeline?.cards[0]?.title).toBe("Resumed poll");
    },
  );

  it("keeps the shown day through a disconnected return and refreshes once the connection is back", async () => {
    const show = mockDocumentVisibility("visible");
    let connected = true;
    let title = "Before sleep";
    const request = vi.fn(async (method: string) => {
      if (!connected) {
        throw new Error("gateway not connected");
      }
      return dayResponse(method, "2026-07-04", title);
    });
    const client = logbookClient(request);
    Object.defineProperty(client, "connected", { get: () => connected });
    const model = createRoot((dispose) => {
      disposals.push(dispose);
      return createLogbook(client);
    });
    flush();
    await model.load();
    expect(model.state.timeline?.cards[0]?.title).toBe("Before sleep");

    show("hidden");
    connected = false;
    title = "After sleep";
    show("visible");
    await advance();
    expect(model.state.error).toBeNull();
    expect(model.state.timeline?.cards[0]?.title).toBe("Before sleep");

    connected = true;
    await advance(1_000);
    expect(model.state.error).toBeNull();
    expect(model.state.timeline?.cards[0]?.title).toBe("After sleep");
  });

  it("keeps a failed status load admitted until its timeline settles", async () => {
    const pending = createDeferred<ReturnType<typeof logbookTimeline>>();
    let historical = false;
    const request = vi.fn(async (method: string) => {
      if (!historical) {
        return dayResponse(method, "2026-07-04", "Current card");
      }
      if (method === "logbook.status") {
        throw new Error("Capture status unavailable");
      }
      return pending.promise;
    });
    const model = createModel(request);
    await model.load();
    historical = true;
    let settled = false;
    const load = model.load({ day: "2026-07-03" }).then(() => {
      settled = true;
    });
    await advance();
    try {
      expect(settled).toBe(false);
      expect(model.state.loading).toBe(true);
    } finally {
      pending.resolve(logbookTimeline("2026-07-03", [{ title: "Historical card" }]));
      await load;
    }
    expect(model.state.timeline?.cards[0]?.title).toBe("Historical card");
    expect(model.state.error).toBe("Capture status unavailable");
    expect(model.state.loading).toBe(false);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("keeps a capture acknowledgement newer than a delayed analysis refresh", async () => {
    const day = "2026-07-04";
    const status = logbookStatus(day);
    const timeline = createDeferred<ReturnType<typeof logbookTimeline>>();
    const model = createModel((method) => {
      if (method === "logbook.timeline") {
        return timeline.promise;
      }
      return Promise.resolve(
        method === "logbook.status"
          ? status
          : method === "logbook.capture.set"
            ? { ...status, capturePaused: true }
            : { started: true },
      );
    });
    await model.analyze();
    await model.setCapturePaused(true);
    expect(model.state.status?.capturePaused).toBe(true);
    timeline.resolve(logbookTimeline(day, [{ title: "Refreshed activity" }]));
    await advance();
    expect(model.state.timeline?.cards[0]?.title).toBe("Refreshed activity");
    expect(model.state.status?.capturePaused).toBe(true);
  });

  it("discards a capture result after its polling owner retires", async () => {
    const pending = createDeferred<unknown>();
    const model = createModel(() => pending.promise);
    const request = model.setCapturePaused(true);
    model.dispose();
    pending.resolve(logbookStatus("2026-07-04"));
    await request;
    expect(model.state.status).toBeNull();
  });

  it("keeps the selected day's standup pending when a previous day finishes", async () => {
    const today = "2026-07-04";
    const previous = "2026-07-03";
    const first = createDeferred<unknown>();
    const second = createDeferred<unknown>();
    const model = createModel(async (method, params) => {
      const day = params && typeof params === "object" && "day" in params ? params.day : today;
      if (method === "logbook.standup") {
        return day === today ? first.promise : second.promise;
      }
      return method === "logbook.status" ? logbookStatus(today) : logbookTimeline(String(day));
    });
    await model.load();
    const old = model.standup(false);
    await model.load({ day: previous });
    expect(model.state.standupLoading).toBe(false);
    const current = model.standup(false);
    expect(current).toBeDefined();
    await model.load({ day: today });
    expect(model.standup(false)).toBeUndefined();
    await model.load({ day: previous });
    first.resolve({ day: today, text: "Later day", updatedMs: 1 });
    await old;
    expect(model.state.standupLoading).toBe(true);
    expect(model.state.standup).toBeNull();
    second.resolve({ day: previous, text: "Earlier day", updatedMs: 2 });
    await current;
    expect(model.state.standupLoading).toBe(false);
    expect(model.state.standup?.text).toBe("Earlier day");
  });

  it.each(["standup", "ask"] as const)(
    "retires older reads and %s results when the day changes",
    async (action) => {
      const older = pendingRefresh();
      const pending = createDeferred<unknown>();
      let newer = false;
      const request = vi.fn((method: string) =>
        method === "logbook.standup" || method === "logbook.ask"
          ? pending.promise
          : newer
            ? Promise.resolve(dayResponse(method, "2026-07-05", "New day"))
            : older.request(method),
      );
      const model = createModel(request);
      const state = model.state;
      const read = model.load({ day: "2026-07-04" });
      const result = action === "standup" ? model.standup(false) : model.ask("What did I do?");
      expect(request).toHaveBeenCalledWith("logbook.timeline", { day: "2026-07-04" });
      newer = true;
      await model.load({ day: "2026-07-05" });
      expect(request).toHaveBeenCalledWith("logbook.timeline", { day: "2026-07-05" });
      older.resolve("Old day");
      pending.resolve(
        action === "standup"
          ? { day: "2026-07-04", text: "Old day", updatedMs: 1 }
          : { answer: "Old day" },
      );
      await Promise.all([read, result]);
      expect(state.status?.today).toBe("2026-07-05");
      expect(state.timeline?.cards[0]?.title).toBe("New day");
      expect(state.loading).toBe(false);
      expect(action === "standup" ? state.standup : state.askAnswer).toBeNull();
    },
  );
});
