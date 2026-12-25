import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWorkboardCard } from "./lib/workboard/test/index-helpers.ts";
import { installDomComponents } from "./test/dom-host.ts";
import { workboardTestHost } from "./test/host.setup.ts";
import { createViewContext } from "./test/host.ts";
import { createWorkboardWidget } from "./widgets.tsx";
import { WorkboardWidgetModel } from "./widgets/runtime.ts";

function mountWidget(
  canMutate = true,
  presented = true,
  kind: "mini" | "card" | "board" = "card",
  widgetProps?: { cardId?: string },
) {
  const fixture = workboardTestHost();
  fixture.connection.connected = true;
  installDomComponents(fixture.host);
  const initialListeners = new Set(fixture.listeners);
  const card = createWorkboardCard();
  const request = vi.fn(async () => ({ cards: [card] }));
  fixture.host.request = request as typeof fixture.host.request;
  const container = document.body.appendChild(document.createElement("div"));
  const widget = { name: "Card", props: widgetProps ?? { cardId: card.id } };
  const props = { sessionKey: "main", widget, canMutate, canGrant: true };
  const context = createViewContext(fixture.host, props, presented);
  const mounted = createWorkboardWidget(fixture.host, kind)(container, context);
  onTestFinished(() => container.remove());
  onTestFinished(() => mounted?.dispose?.());
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const notify = () => {
    fixture.notify();
    flush();
  };
  const present = (visible: boolean) => {
    mounted?.update?.({ ...context, presented: visible });
    flush();
  };
  const title = (text = card.title) =>
    vi.waitFor(() => expect(container.textContent).toContain(text));
  return { ...fixture, request, card, container, present, notify, title, initialListeners };
}

it("does not derive cards for unrelated host notifications but updates permission and card changes", async () => {
  const w = mountWidget();
  await w.title();
  const select = w.container.querySelector("select")!;
  expect(select.closest("[title]")).toBeNull();
  const deriveCards = vi.spyOn(WorkboardWidgetModel.prototype, "cards", "get");
  w.notify();
  expect(deriveCards).not.toHaveBeenCalled();
  expect(w.container.querySelector("select")).toBe(select);
  expect(w.request).toHaveBeenCalledTimes(1);

  Object.assign(w.host, { locale: "es" });
  w.notify();
  await vi.waitFor(() => expect(select.getAttribute("aria-label")).toBe(`Estado: ${w.card.title}`));
  expect(deriveCards).not.toHaveBeenCalled();
  for (const canWrite of [false, true]) {
    w.connection.canWrite = canWrite;
    w.notify();
    expect(select.disabled).toBe(!canWrite);
  }

  w.request.mockResolvedValueOnce({ cards: [{ ...w.card, title: "Changed card" }] });
  w.emit("plugin.workboard.changed", {});
  await w.title("Changed card");
  expect(deriveCards).toHaveBeenCalled();
  expect(w.container.querySelector("select")).toBe(select);
});

it.each([false, true])("blocks read-only/hidden mutations (canMutate=%s)", async (canMutate) => {
  const w = mountWidget(canMutate, false);
  expect(w.request).not.toHaveBeenCalled();
  w.present(true);
  await w.title();
  const select = w.container.querySelector("select")!;
  w.present(!canMutate);
  expect(w.container.querySelector("select")).toBe(select);
  expect(select.disabled).toBe(true);
  select.value = "done";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  expect(w.request).toHaveBeenCalledTimes(1);
  if (canMutate) {
    expect(w.listeners).toEqual(w.initialListeners);
    expect(w.events.get("plugin.workboard.changed")?.size).toBe(0);
    const deriveCards = vi.spyOn(WorkboardWidgetModel.prototype, "cards", "get");
    w.notify();
    expect(deriveCards).not.toHaveBeenCalled();
    w.emit("plugin.workboard.changed", {});
    expect(w.request).toHaveBeenCalledTimes(1);
    w.present(true);
    await vi.waitFor(() => expect(w.request).toHaveBeenCalledTimes(2));
  }
});

it.each([
  { cardId: undefined, role: "alert", message: "No Workboard card is linked to this widget." },
  {
    cardId: "unmatched-card",
    role: null,
    message: "The linked Workboard card isn’t available here.",
  },
])("distinguishes missing and unmatched card links (cardId=$cardId)", async (testCase) => {
  const { container, title } = mountWidget(true, true, "card", { cardId: testCase.cardId });
  await title(testCase.message);
  expect(container.querySelector(".workboard-widget__state")?.getAttribute("role")).toBe(
    testCase.role,
  );
  expect(container.querySelector("button, a")).toBeNull();
});

it("offers retry after an owner request fails, then replaces the error with cards", async () => {
  const { request, present, title, container } = mountWidget(true, false);
  request.mockRejectedValueOnce(new Error("Catalog temporarily unavailable"));
  present(true);
  await title("Catalog temporarily unavailable");
  container.querySelector<HTMLButtonElement>("button")!.click();
  await title();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("stops refused widget reads and recovers when read access returns", async () => {
  const w = mountWidget(true, false);
  w.request.mockRejectedValueOnce(
    new GatewayProtocolRequestError({ code: "FORBIDDEN", message: "Workboard read denied" }),
  );
  w.present(true);
  await w.title("Workboard read denied");
  w.emit("plugin.workboard.changed", {});
  await Promise.resolve();
  expect(w.request).toHaveBeenCalledTimes(1);

  w.connection.canRead = false;
  w.notify();
  expect(w.request).toHaveBeenCalledTimes(1);
  w.connection.canRead = true;
  w.notify();
  await w.title();
  expect(w.request).toHaveBeenCalledTimes(2);
});

it.each(["mini", "board"] as const)(
  "opens the board in app from the %s widget and leaves modified clicks to the browser",
  async (kind) => {
    const w = mountWidget(true, true, kind);
    await w.title("Open board");
    const link = w.container.querySelector<HTMLAnchorElement>("header a")!;
    expect(link.getAttribute("href")).toBe("/workboard");
    const click = (init: MouseEventInit = {}) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      link.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(click({ metaKey: true })).toBe(false);
    expect(click({ button: 1 })).toBe(false);
    expect(w.host.navigation.openPage).not.toHaveBeenCalled();
    expect(click()).toBe(true);
    expect(w.host.navigation.openPage).toHaveBeenCalledExactlyOnceWith({
      id: "workboard",
      path: [],
    });
  },
);
