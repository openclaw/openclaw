import { describe, expect, it } from "vitest";
import {
  NAVIGATION_AUTO_COLLAPSE_IDLE,
  NAVIGATION_OPENED_BY_USER,
  nextNavigationAutoCollapse,
  type NavigationAutoCollapse,
} from "./navigation-auto-collapse.ts";

const MIN = 600;
const REOPEN = 632;
const CHAT_MIN = 400;
const CHAT_REOPEN = 432;
const homeCollapsed: NavigationAutoCollapse = {
  collapsed: true,
  userOpened: false,
  homeCollapsed: true,
  chatCollapsed: false,
};
const chatCollapsed: NavigationAutoCollapse = {
  collapsed: true,
  userOpened: false,
  homeCollapsed: false,
  chatCollapsed: true,
};

function sweep(widths: number[], start = NAVIGATION_AUTO_COLLAPSE_IDLE) {
  let state = start;
  return widths.map((width) => {
    state = nextNavigationAutoCollapse(state, width, false);
    return state.collapsed;
  });
}

describe("nextNavigationAutoCollapse", () => {
  it("collapses below the center minimum and reopens only past the hysteresis band", () => {
    expect(sweep([MIN + 100, MIN, MIN - 1, MIN + 10, REOPEN - 1, REOPEN, MIN + 10])).toEqual([
      false,
      false,
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it("does not flap while the width jitters around the limit", () => {
    expect(sweep([MIN - 2, MIN + 2, MIN - 2, MIN + 20, MIN - 1])).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it("keeps a sidebar the user opened while narrow until the window widens", () => {
    const narrow = MIN - 120;
    expect(nextNavigationAutoCollapse(NAVIGATION_OPENED_BY_USER, narrow, false)).toEqual(
      NAVIGATION_OPENED_BY_USER,
    );
    expect(sweep([narrow - 40, REOPEN, narrow], NAVIGATION_OPENED_BY_USER)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("keeps separate Home and chat hysteresis bands when a panel is open", () => {
    expect(nextNavigationAutoCollapse(homeCollapsed, 570, false, 540)).toEqual(homeCollapsed);
    expect(nextNavigationAutoCollapse(NAVIGATION_AUTO_COLLAPSE_IDLE, 600, false, 399)).toEqual(
      chatCollapsed,
    );
    expect(nextNavigationAutoCollapse(chatCollapsed, REOPEN, false, CHAT_REOPEN - 1)).toEqual(
      chatCollapsed,
    );
    expect(nextNavigationAutoCollapse(chatCollapsed, REOPEN, false, CHAT_REOPEN)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
    expect(nextNavigationAutoCollapse(NAVIGATION_OPENED_BY_USER, 700, false, 100)).toEqual(
      NAVIGATION_OPENED_BY_USER,
    );
  });

  it("restores the Home-only state when a chat panel is the only collapse cause", () => {
    const homeOpen = nextNavigationAutoCollapse(NAVIGATION_AUTO_COLLAPSE_IDLE, 610, false);
    expect(homeOpen).toEqual(NAVIGATION_AUTO_COLLAPSE_IDLE);
    const chatOnly = nextNavigationAutoCollapse(homeOpen, 610, false, CHAT_MIN - 50);
    expect(chatOnly).toEqual(chatCollapsed);
    expect(nextNavigationAutoCollapse(chatOnly, 610, false)).toEqual(NAVIGATION_AUTO_COLLAPSE_IDLE);
  });

  it("keeps Home's own collapse latched after a chat panel closes", () => {
    const home = nextNavigationAutoCollapse(NAVIGATION_AUTO_COLLAPSE_IDLE, MIN - 10, false);
    expect(home).toEqual(homeCollapsed);
    const both = nextNavigationAutoCollapse(home, 610, false, CHAT_MIN - 50);
    expect(both).toEqual({ ...homeCollapsed, chatCollapsed: true });
    expect(nextNavigationAutoCollapse(both, 610, false)).toEqual(homeCollapsed);
    expect(nextNavigationAutoCollapse(homeCollapsed, REOPEN - 1, false)).toEqual(homeCollapsed);
    expect(nextNavigationAutoCollapse(homeCollapsed, REOPEN, false)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
  });

  it("lets a chat panel collapse without a shell dock and clears a stale Home latch", () => {
    expect(
      nextNavigationAutoCollapse(NAVIGATION_AUTO_COLLAPSE_IDLE, null, false, CHAT_MIN - 1),
    ).toEqual(chatCollapsed);
    expect(nextNavigationAutoCollapse(homeCollapsed, null, false, CHAT_MIN + 100)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
    expect(nextNavigationAutoCollapse(homeCollapsed, null, false, CHAT_MIN - 1)).toEqual(
      chatCollapsed,
    );
    expect(nextNavigationAutoCollapse(chatCollapsed, null, false, CHAT_REOPEN)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
    expect(nextNavigationAutoCollapse(NAVIGATION_OPENED_BY_USER, null, false, 100)).toEqual(
      NAVIGATION_OPENED_BY_USER,
    );
    expect(nextNavigationAutoCollapse(NAVIGATION_OPENED_BY_USER, null, false, CHAT_REOPEN)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
  });

  it("leaves a saved collapse and unmeasured layouts to their own owners", () => {
    expect(nextNavigationAutoCollapse(homeCollapsed, 200, true)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
    expect(nextNavigationAutoCollapse(homeCollapsed, null, false)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
    expect(nextNavigationAutoCollapse(NAVIGATION_OPENED_BY_USER, null, false)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
  });
});
