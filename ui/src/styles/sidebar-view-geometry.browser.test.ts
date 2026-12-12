import { expect, it } from "vitest";
import baseStyles from "./base.css?inline";
import layoutStyles from "./layout.css?inline";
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

it("starts every sidebar view's list at the Sessions row geometry", () => {
  const frame = document.createElement("iframe");
  frame.width = "1200";
  frame.height = "600";
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    const style = doc.createElement("style");
    style.textContent = [baseStyles, layoutStyles, sidebarRailStyles].join("\n");
    doc.head.append(style);
    const measure = (view: string, row: string, lead: string, text: string) => {
      doc.body.innerHTML = `
        <div class="shell"><aside class="sidebar sidebar--rail" style="width: 260px">
          <div class="sidebar-shell"><div class="sidebar-shell__content">
            <div class="sidebar-shell__body">${view}</div>
          </div></div>
        </aside></div>`;
      const body = doc.querySelector(".sidebar-shell__body")!.getBoundingClientRect();
      const offset = (selector: string) => {
        const box = doc.querySelector(selector)!.getBoundingClientRect();
        return { left: box.left - body.left, top: box.top - body.top };
      };
      return {
        rowTop: offset(row).top,
        leadLeft: offset(lead).left,
        textLeft: offset(text).left,
      };
    };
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
  } finally {
    frame.remove();
  }
});
