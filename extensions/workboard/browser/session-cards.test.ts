import "./test/dom.setup.ts";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { ControlUiAccessory } from "openclaw/plugin-sdk/control-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWorkboardCard } from "./lib/workboard/test/index-helpers.ts";
import type { WorkboardCard } from "./lib/workboard/types.ts";
import { createWorkboardSessionAccessory } from "./session-accessory.tsx";
import { createWorkboardSessionCardQueries } from "./session-cards.ts";
import { workboardTestHost } from "./test/host.setup.ts";
import { createViewContext } from "./test/host.ts";
import { createWorkboardWatchedCardsAccessory } from "./watched-cards.tsx";

it("shares one session read between the header chip and the watched-cards pin", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fixture = workboardTestHost();
  fixture.connection.connected = true;
  const sessionKey = "agent:main:dashboard:watch";
  const linked = createWorkboardCard({
    id: "linked",
    title: "Linked work",
    status: "running",
    sessionKey,
  });
  const watched = createWorkboardCard({
    id: "watched",
    title: "Watched work",
    status: "review",
    metadata: { automation: { wakeSessionKey: sessionKey } },
  });
  let cards: WorkboardCard[] = [linked, watched];
  const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({ cards }));
  fixture.host.request = request as typeof fixture.host.request;
  const queries = createWorkboardSessionCardQueries(fixture.host);
  onTestFinished(() => queries.dispose());
  const mount = (view: ControlUiAccessory["mount"]) => {
    const container = document.body.appendChild(document.createElement("div"));
    const context = createViewContext(fixture.host, { sessionKey });
    const handle = view(container, context);
    onTestFinished(() => handle?.dispose?.());
    return {
      container,
      present: (presented: boolean) => handle?.update?.({ ...context, presented }),
      dispose: () => handle?.dispose?.(),
    };
  };
  const changed = (revision: number) =>
    fixture.emit("plugin.workboard.changed", { epoch: "shared", revision });

  const header = mount(createWorkboardSessionAccessory(queries));
  const pin = mount(createWorkboardWatchedCardsAccessory(queries));
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledExactlyOnceWith("workboard.cards.list", { sessionKey });
  expect(header.container.textContent).toContain("Linked work");
  expect(header.container.textContent).not.toContain("Watched work");
  expect(pin.container.textContent).toContain("Watched work");
  expect(pin.container.textContent).not.toContain("Linked work");

  const otherPane = mount(createWorkboardWatchedCardsAccessory(queries));
  await vi.advanceTimersByTimeAsync(0);
  expect(otherPane.container.textContent).toContain("Watched work");
  expect(request).toHaveBeenCalledOnce();
  otherPane.dispose();

  const inFlight = createDeferred<unknown>();
  request.mockReturnValueOnce(inFlight.promise as Promise<{ cards: WorkboardCard[] }>);
  changed(2);
  changed(3);
  changed(4);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(2);
  cards = [linked, { ...watched, status: "blocked", updatedAt: 2 }];
  inFlight.resolve({ cards: [linked, watched] });
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(3);
  expect(pin.container.querySelector(".workboard-watched-pin__status")?.textContent).toBe(
    "Blocked",
  );

  request.mockRejectedValueOnce(new Error("Temporary read failure"));
  cards = [linked, { ...watched, title: "Recovered after retry", status: "review" }];
  changed(5);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(4);
  expect(pin.container.querySelector(".workboard-watched-pin__status")?.textContent).toBe(
    "Blocked",
  );
  await vi.advanceTimersByTimeAsync(2_000);
  expect(request).toHaveBeenCalledTimes(5);
  expect(pin.container.textContent).toContain("Recovered after retry");

  header.present(false);
  pin.present(false);
  cards = [linked, { ...watched, title: "Watched while parked", status: "review" }];
  changed(6);
  changed(7);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(5);
  expect(pin.container.childElementCount).toBe(0);

  header.present(true);
  pin.present(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(6);
  expect(pin.container.textContent).toContain("Watched while parked");

  header.dispose();
  expect(header.container.childElementCount).toBe(0);
  cards = [linked, { ...watched, title: "Renamed after header left", status: "review" }];
  changed(8);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(7);
  expect(pin.container.textContent).toContain("Renamed after header left");

  pin.dispose();
  changed(9);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(7);
});

it("stops paginated reads when consumers park and rejects malformed continuation pages", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fixture = workboardTestHost();
  fixture.connection.connected = true;
  const sessionKey = "agent:main:dashboard:paged";
  const first = createWorkboardCard({ id: "first", title: "First page", status: "running" });
  const second = createWorkboardCard({ id: "second", title: "Second page", status: "review" });
  const cursor = { position: 1, createdAt: first.createdAt, id: first.id };
  const pageOne = createDeferred<unknown>();
  const request = vi.fn(
    async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({
      cards: [first],
    }),
  );
  fixture.host.request = request as typeof fixture.host.request;
  const queries = createWorkboardSessionCardQueries(fixture.host);
  onTestFinished(() => queries.dispose());
  let changed = 0;
  const consumer = queries.observe(() => {
    changed += 1;
  });
  onTestFinished(() => consumer.dispose());

  request.mockReturnValueOnce(pageOne.promise);
  consumer.sync(sessionKey, true);
  consumer.sync(sessionKey, false);
  pageOne.resolve({
    cards: [first],
    revision: { epoch: "paged", revision: 1 },
    nextCursor: cursor,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(1);
  expect(changed).toBe(0);

  request.mockResolvedValueOnce({
    cards: [first],
    revision: { epoch: "paged", revision: 1 },
    nextCursor: cursor,
  });
  request.mockResolvedValueOnce({ cards: [second] });
  consumer.sync(sessionKey, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(3);
  expect(consumer.cards().map((card) => card.id)).toEqual(["first", "second"]);

  request.mockResolvedValueOnce({
    cards: [first],
    revision: { epoch: "paged", revision: 2 },
    nextCursor: cursor,
  });
  request.mockResolvedValueOnce({ broken: true });
  fixture.emit("plugin.workboard.changed", { epoch: "paged", revision: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(5);
  expect(consumer.cards().map((card) => card.id)).toEqual(["first", "second"]);
  request.mockResolvedValueOnce({
    cards: [first, second],
    revision: { epoch: "paged", revision: 4 },
  });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(request).toHaveBeenCalledTimes(6);
  expect(consumer.cards().map((card) => card.id)).toEqual(["first", "second"]);
});
