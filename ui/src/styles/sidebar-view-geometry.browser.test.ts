import { expect, it } from "vitest";
import appSidebarStyles from "./app-sidebar.css?inline";
import baseStyles from "./base.css?inline";
import componentStyles from "./components.css?inline";
import layoutStyles from "./layout.css?inline";
import mobileStyles from "./layout.mobile.css?inline";
import sidebarRailStyles from "./sidebar-rail.css?inline";

const sessionsView = `
  <section class="sidebar-sessions">
    <div class="sidebar-recent-sessions">
      <div class="sidebar-recent-sessions__group sidebar-recent-sessions__group--inline-owner">
        <div class="sidebar-recent-sessions__list">
          <div class="sidebar-recent-session session-row-host sidebar-recent-session--single-line">
            <a class="sidebar-recent-session__link" href="#">
              <span class="sidebar-session-indicator"><span class="session-glyph"></span></span>
              <span class="sidebar-recent-session__text">
                <span class="sidebar-recent-session__name">Release review</span>
              </span>
            </a>
          </div>
        </div>
      </div>
    </div>
  </section>`;

const peopleView = `
  <section class="sidebar-online">
    <div class="sidebar-online__overview">
      <a class="nav-item" href="#">
        <span class="nav-item__icon"><svg viewBox="0 0 16 16"></svg></span>
        <span class="nav-item__text">Activity</span>
      </a>
    </div>
  </section>`;

const automationsView = `
  <div class="sidebar-automations">
    <a class="nav-item sidebar-automations__new" href="#">
      <span class="nav-item__icon"><svg viewBox="0 0 16 16"></svg></span>
      <span class="nav-item__text">New automation</span>
    </a>
  </div>`;

it.each([1280, 820, 400])("aligns sidebar views with Sessions at %i px", (width) => {
  const frame = document.createElement("iframe");
  frame.width = String(width);
  frame.height = "600";
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    const style = doc.createElement("style");
    style.textContent = [
      baseStyles,
      layoutStyles,
      mobileStyles,
      appSidebarStyles,
      sidebarRailStyles,
    ].join("\n");
    doc.head.append(style);
    const measure = (view: string, row: string, lead: string, text: string) => {
      doc.body.innerHTML = `
        <div class="shell${width <= 820 ? " shell--mobile-nav" : ""}"><aside class="sidebar sidebar--rail" style="width: 260px">
          <div class="sidebar-shell"><div class="sidebar-shell__content">
            <div class="sidebar-shell__body">${view}</div>
          </div></div>
        </aside></div>`;
      const body = doc.querySelector(".sidebar-shell__body")!.getBoundingClientRect();
      const offset = (selector: string) => {
        const box = doc.querySelector(selector)!.getBoundingClientRect();
        return {
          start: doc.documentElement.dir === "rtl" ? body.right - box.right : box.left - body.left,
          top: box.top - body.top,
        };
      };
      return {
        rowTop: offset(row).top,
        leadStart: offset(lead).start,
        textStart: offset(text).start,
      };
    };
    for (const direction of ["ltr", "rtl"]) {
      doc.documentElement.dir = direction;
      const sessions = measure(
        sessionsView,
        ".sidebar-recent-session",
        ".sidebar-session-indicator",
        ".sidebar-recent-session__name",
      );
      expect(sessions.rowTop).toBeGreaterThan(0);
      expect(measure(peopleView, ".nav-item", ".nav-item__icon", ".nav-item__text")).toEqual(
        sessions,
      );
      expect(measure(automationsView, ".nav-item", ".nav-item__icon", ".nav-item__text")).toEqual(
        sessions,
      );
    }
  } finally {
    frame.remove();
  }
});

it.each([
  { width: 1280, count: 2, textScale: 1 },
  { width: 1280, count: 12, textScale: 1 },
  { width: 1280, count: 12, textScale: 1.4 },
  { width: 400, count: 2, textScale: 1 },
  { width: 400, count: 12, textScale: 1.4 },
])(
  "adds the child unread dot without moving the row at $width px, count $count, scale $textScale",
  ({ width, count, textScale }) => {
    const frame = document.createElement("iframe");
    frame.width = String(width);
    frame.height = "600";
    document.body.append(frame);
    try {
      const doc = frame.contentDocument!;
      const style = doc.createElement("style");
      style.textContent = [
        baseStyles,
        layoutStyles,
        mobileStyles,
        componentStyles,
        appSidebarStyles,
      ].join("\n");
      doc.head.append(style);
      doc.documentElement.style.setProperty("--control-ui-text-scale", String(textScale));
      doc.body.innerHTML = `
        <div class="shell${width <= 820 ? " shell--mobile-nav" : ""}"><aside class="sidebar" style="width: 260px">
          <div class="sidebar-shell">
            <div class="sidebar-recent-session session-row-host sidebar-recent-session--single-line">
              <a class="sidebar-recent-session__link" href="#">Lead</a>
              <button class="sidebar-child-session-toggle">
                <span class="sidebar-child-session-toggle__icon"><svg viewBox="0 0 16 16"></svg></span>
                <span class="sidebar-child-session-toggle__count">${count}</span>
              </button>
            </div>
          </div>
        </aside></div>`;
      const countElement = doc.querySelector(".sidebar-child-session-toggle__count")!;
      const number = doc.createRange();
      number.selectNodeContents(countElement.firstChild!);
      const dot = doc.createElement("span");
      dot.className = "session-unread-dot sidebar-child-session-toggle__unread";
      const box = (selector: string) => doc.querySelector(selector)!.getBoundingClientRect();
      const measure = () => ({
        link: box(".sidebar-recent-session__link").toJSON(),
        toggle: box(".sidebar-child-session-toggle").toJSON(),
        icon: box(".sidebar-child-session-toggle__icon svg").toJSON(),
        number: number.getBoundingClientRect().toJSON(),
      });
      for (const direction of ["ltr", "rtl"]) {
        doc.documentElement.dir = direction;
        dot.remove();
        const read = measure();
        countElement.append(dot);
        expect(measure()).toEqual(read);
        const unread = dot.getBoundingClientRect();
        expect(unread.width).toBe(6);
        expect(unread.left).toBeGreaterThanOrEqual(read.toggle.left);
        expect(unread.right).toBeLessThanOrEqual(read.toggle.right);
        for (const content of [read.number, read.icon]) {
          expect(content.width).toBeGreaterThan(0);
          expect(
            unread.right <= content.left ||
              unread.left >= content.right ||
              unread.bottom <= content.top ||
              unread.top >= content.bottom,
          ).toBe(true);
        }
      }
    } finally {
      frame.remove();
    }
  },
);
