import { describe, expect, it } from "vitest";
import {
  CHAT_BESIDE_PANEL_MIN_WIDTH,
  NAVIGATION_AUTO_COLLAPSE_IDLE,
  NAVIGATION_OPENED_BY_USER,
  nextNavigationAutoCollapse,
  type NavigationAutoCollapse,
} from "./navigation-auto-collapse.ts";

const MIN = 600;
const REOPEN = 632;
const collapsed: NavigationAutoCollapse = { collapsed: true, userOpened: false };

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

  it("lets a chat beside a panel keep its sidebar until the narrower limit", () => {
    const beside = CHAT_BESIDE_PANEL_MIN_WIDTH;
    expect(
      nextNavigationAutoCollapse(NAVIGATION_AUTO_COLLAPSE_IDLE, beside, false, beside),
    ).toEqual(NAVIGATION_AUTO_COLLAPSE_IDLE);
    expect(
      nextNavigationAutoCollapse(NAVIGATION_AUTO_COLLAPSE_IDLE, beside - 1, false, beside)
        .collapsed,
    ).toBe(true);
    expect(nextNavigationAutoCollapse(collapsed, beside + 31, false, beside).collapsed).toBe(true);
    expect(nextNavigationAutoCollapse(collapsed, beside + 32, false, beside)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
  });

  it("leaves a saved collapse and unmeasured layouts to their own owners", () => {
    expect(nextNavigationAutoCollapse(collapsed, 200, true)).toEqual(NAVIGATION_AUTO_COLLAPSE_IDLE);
    expect(nextNavigationAutoCollapse(collapsed, null, false)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
    expect(nextNavigationAutoCollapse(NAVIGATION_OPENED_BY_USER, null, false)).toEqual(
      NAVIGATION_AUTO_COLLAPSE_IDLE,
    );
  });
});
