import "../../test/dom.setup.ts";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkboardCard } from "../../lib/workboard/test/index-helpers.ts";
import { afterWorkboardUpdate as settle } from "../../test/settle.ts";
import { requireButton } from "./view.test-support.ts";
import { mountPage } from "./workboard-page.test-support.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function linkedPage() {
  const page = mountPage({ boardId: "ops", cardId: "linked" });
  const first = createWorkboardCard({
    id: "first",
    title: "Release notes",
    metadata: { automation: { boardId: "ops" } },
  });
  const linked = { ...first, id: "linked", notes: "Website wording", position: 50000 };
  const payload = {
    cards: [first],
    nextCursor: { id: first.id, position: first.position, createdAt: first.createdAt },
  };
  const original = page.request.getMockImplementation()!;
  page.request.mockImplementation(async (method, params) => {
    if (method === "workboard.cards.list") {
      return payload;
    }
    if (method === "workboard.cards.runs") {
      return { card: linked, attempts: [] };
    }
    return original(method, params);
  });
  return { ...page, linked, payload };
}

it.each(["manual", "reconnect", "live"] as const)(
  "resolves the pending link after a failed initial read via %s, once only",
  async (recovery) => {
    const page = linkedPage();
    const request = page.request.getMockImplementation()!;
    let fail = true;
    page.request.mockImplementation(async (method, params) => {
      if (method === "workboard.cards.list" && fail) {
        throw new Error("List unavailable");
      }
      return request(method, params);
    });
    page.fixture.connection.connected = true;
    page.fixture.notify();
    await settle(() => expect(page.workboard.state.error).toBe("List unavailable"));
    const reads = () =>
      page.request.mock.calls.filter(([method]) => method === "workboard.cards.list").length;
    expect(reads()).toBe(1);
    page.fixture.notify();
    await settle(() => expect(reads()).toBe(1));
    expect(page.container.querySelector(".workboard-detail")).toBeNull();
    fail = false;
    if (recovery === "manual") {
      requireButton(page.container, "Refresh").click();
    } else if (recovery === "live") {
      page.fixture.emit("plugin.workboard.changed", { epoch: "test", revision: 1 });
    } else {
      page.fixture.connection.connected = false;
      page.fixture.notify();
      await settle(() => {});
      page.fixture.connection.connected = true;
      page.fixture.notify();
    }
    await settle(() =>
      expect(page.container.querySelector(".workboard-detail")?.textContent).toContain(
        page.linked.notes,
      ),
    );
    expect(page.request).toHaveBeenCalledWith("workboard.cards.runs", { id: page.linked.id });
    requireButton(page.container.querySelector(".workboard-detail")!, "Close").click();
    await settle(() => expect(page.container.querySelector(".workboard-detail")).toBeNull());
    requireButton(page.container, "Refresh").click();
    await settle(() => expect(page.container.querySelector(".workboard-detail")).toBeNull());
    page.fixture.connection.connected = false;
    page.fixture.notify();
    await settle(() => {});
    page.fixture.connection.connected = true;
    page.fixture.notify();
    await settle(() => expect(page.container.querySelector(".workboard-detail")).toBeNull());
  },
);

it("resumes a linked navigation interrupted by disconnect without accepting its stale read", async () => {
  const page = linkedPage();
  const held = createDeferred<unknown>();
  const request = page.request.getMockImplementation()!;
  let first = true;
  page.request.mockImplementation(async (method, params) => {
    if (method === "workboard.cards.list" && first) {
      first = false;
      return held.promise;
    }
    return request(method, params);
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await settle(() => expect(page.workboard.state.loading).toBe(true));
  page.fixture.connection.connected = false;
  page.fixture.notify();
  await settle(() => {});
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await settle(() => expect(page.workboard.state.detailCardId).toBe(page.linked.id));
  held.resolve({ cards: [] });
  await settle(() =>
    expect(page.container.querySelector(".workboard-detail")?.textContent).toContain(
      page.linked.notes,
    ),
  );
});

it.each(["scope", "board"] as const)(
  "does not open a pending target after the %s changes",
  async (change) => {
    const page = linkedPage();
    const held = createDeferred<unknown>();
    const request = page.request.getMockImplementation()!;
    page.request.mockImplementation((method, params) =>
      method === "workboard.cards.runs" ? held.promise : request(method, params),
    );
    page.fixture.connection.connected = true;
    page.fixture.notify();
    await settle(() =>
      expect(page.request).toHaveBeenCalledWith("workboard.cards.runs", { id: page.linked.id }),
    );
    if (change === "scope") {
      page.fixture.host.agents.setScope("writer");
    } else {
      page.navigate("product");
    }
    await settle(() => {});
    held.resolve({ card: page.linked, attempts: [] });
    await settle(() => expect(page.container.querySelector(".workboard-detail")).toBeNull());
    requireButton(page.container, "Refresh").click();
    await settle(() => expect(page.container.querySelector(".workboard-detail")).toBeNull());
  },
);
