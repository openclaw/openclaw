import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  buildProps,
  buildResult,
  disposeSessionViews,
  renderSessionsView,
} from "./view.test-support.tsx";
import iconButtonStyles from "../../components/solid/icon-button.css?inline";
import baseStyles from "../../styles/base.css?inline";
import sessionStyles from "../../styles/sessions.css?inline";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");

async function renderToolbar(width: number, viewport = 1280) {
  const { page } = await import("vitest/browser");
  await page.viewport(viewport, 800);
  const container = document.createElement("openclaw-sessions-page");
  container.style.display = "block";
  container.style.width = `${width}px`;
  const styles = document.createElement("style");
  styles.textContent = baseStyles + iconButtonStyles + sessionStyles;
  document.head.append(styles);
  document.body.append(container);
  onTestFinished(() => {
    disposeSessionViews();
    container.remove();
    styles.remove();
  });
  renderSessionsView(
    buildProps(buildResult({ key: "agent:main:incident-review", kind: "direct" })),
    container,
  );
  const toolbar = await vi.waitFor(() =>
    expectDefined(container.querySelector<HTMLElement>(".sessions-controls"), "toolbar"),
  );
  const element = (selector: string) =>
    expectDefined(toolbar.querySelector<HTMLElement>(selector), selector);
  const middle = (selector: string) => {
    const rect = element(selector).getBoundingClientRect();
    return Math.round(rect.top + rect.height / 2);
  };
  return { toolbar: toolbar.getBoundingClientRect(), element, middle };
}

describe.skipIf(!hasBrowserLayout)("sessions toolbar layout", () => {
  it("keeps the active filter count beside the icon inside the phone search bar", async () => {
    const { element, middle } = await renderToolbar(376, 400);
    const trigger = ".sessions-filter-popover__trigger";
    const count = ".sessions-filter-popover__count";
    const icon = `${trigger} svg`;
    expect(middle(count)).toBe(middle(icon));
    expect(middle(icon)).toBe(middle(".sessions-search__input"));
    expect(element(count).getBoundingClientRect().right).toBeLessThanOrEqual(
      element(trigger).getBoundingClientRect().right,
    );
  });

  it("keeps every control on one row at full width", async () => {
    const { middle } = await renderToolbar(888);
    const row = middle(".sessions-search");
    expect(middle(".sessions-state")).toBe(row);
    expect(middle(".sessions-filter-popover__trigger")).toBe(row);
    expect(middle(".sessions-select")).toBe(row);
  });

  it("gives search its own row and keeps the actions together at the trailing edge", async () => {
    const { toolbar, element, middle } = await renderToolbar(600);
    expect(element(".sessions-search").getBoundingClientRect().width).toBe(toolbar.width);
    const actions = middle(".sessions-state");
    expect(actions).toBeGreaterThan(middle(".sessions-search"));
    expect(middle(".sessions-filter-popover__trigger")).toBe(actions);
    expect(middle(".sessions-select")).toBe(actions);
    expect(element(".sessions-select").getBoundingClientRect().right).toBe(toolbar.right);
  });

  it("turns Filters and Select into labeled icons in a narrow column", async () => {
    const { element, middle } = await renderToolbar(440);
    const filters = element(".sessions-filter-popover__trigger");
    const select = element(".sessions-select");
    expect(getComputedStyle(element(".sessions-filter-popover__trigger-label")).display).toBe(
      "none",
    );
    expect(getComputedStyle(element(".sessions-select__label")).display).toBe("none");
    expect(getComputedStyle(element(".sessions-select__icon")).display).not.toBe("none");
    expect(filters.getAttribute("aria-label")).toMatch(/^Filters/);
    expect(select.getAttribute("aria-label")).toBe("Select");
    expect(middle(".sessions-select")).toBe(middle(".sessions-state"));
  });
});
