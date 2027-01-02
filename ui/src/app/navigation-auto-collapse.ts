const COMPOSER_FULL_TOOLBAR_MIN_WIDTH = 560;
const CENTER_COLUMN_GUTTERS = 40;

const CENTER_COLUMN_MIN_WIDTH = COMPOSER_FULL_TOOLBAR_MIN_WIDTH + CENTER_COLUMN_GUTTERS;
const REOPEN_MARGIN = 32;

export const CHAT_BESIDE_PANEL_MIN_WIDTH = 400;

export type NavigationAutoCollapse = {
  readonly collapsed: boolean;
  readonly userOpened: boolean;
  readonly homeCollapsed: boolean;
  readonly chatCollapsed: boolean;
};

export const NAVIGATION_AUTO_COLLAPSE_IDLE: NavigationAutoCollapse = {
  collapsed: false,
  userOpened: false,
  homeCollapsed: false,
  chatCollapsed: false,
};

export const NAVIGATION_OPENED_BY_USER: NavigationAutoCollapse = {
  collapsed: false,
  userOpened: true,
  homeCollapsed: false,
  chatCollapsed: false,
};

export function nextNavigationAutoCollapse(
  state: NavigationAutoCollapse,
  centerWidth: number | null,
  preferenceCollapsed: boolean,
  chatWidth?: number | null,
): NavigationAutoCollapse {
  const chat = typeof chatWidth === "number" ? chatWidth : null;
  if (preferenceCollapsed || (centerWidth === null && chat === null)) {
    return NAVIGATION_AUTO_COLLAPSE_IDLE;
  }
  if (state.userOpened) {
    if (
      (centerWidth === null || centerWidth >= CENTER_COLUMN_MIN_WIDTH + REOPEN_MARGIN) &&
      (chat === null || chat >= CHAT_BESIDE_PANEL_MIN_WIDTH + REOPEN_MARGIN)
    ) {
      return NAVIGATION_AUTO_COLLAPSE_IDLE;
    }
    return state;
  }
  const homeCollapsed =
    centerWidth !== null &&
    (state.homeCollapsed
      ? centerWidth < CENTER_COLUMN_MIN_WIDTH + REOPEN_MARGIN
      : centerWidth < CENTER_COLUMN_MIN_WIDTH);
  const chatCollapsed =
    chat !== null &&
    (state.chatCollapsed
      ? chat < CHAT_BESIDE_PANEL_MIN_WIDTH + REOPEN_MARGIN
      : chat < CHAT_BESIDE_PANEL_MIN_WIDTH);
  if (!homeCollapsed && !chatCollapsed) {
    return NAVIGATION_AUTO_COLLAPSE_IDLE;
  }
  return { collapsed: true, userOpened: false, homeCollapsed, chatCollapsed };
}
