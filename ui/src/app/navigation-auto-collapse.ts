const COMPOSER_FULL_TOOLBAR_MIN_WIDTH = 560;
const CENTER_COLUMN_GUTTERS = 40;

const CENTER_COLUMN_MIN_WIDTH = COMPOSER_FULL_TOOLBAR_MIN_WIDTH + CENTER_COLUMN_GUTTERS;
const REOPEN_MARGIN = 32;

/** Beside a panel the chat may get narrower than the full toolbar, but not too narrow to read. */
export const CHAT_BESIDE_PANEL_MIN_WIDTH = 400;

export type NavigationAutoCollapse = {
  readonly collapsed: boolean;
  readonly userOpened: boolean;
};

export const NAVIGATION_AUTO_COLLAPSE_IDLE: NavigationAutoCollapse = {
  collapsed: false,
  userOpened: false,
};

export const NAVIGATION_OPENED_BY_USER: NavigationAutoCollapse = {
  collapsed: false,
  userOpened: true,
};

export function nextNavigationAutoCollapse(
  state: NavigationAutoCollapse,
  centerWidth: number | null,
  preferenceCollapsed: boolean,
  minWidth = CENTER_COLUMN_MIN_WIDTH,
): NavigationAutoCollapse {
  if (centerWidth === null || preferenceCollapsed || centerWidth >= minWidth + REOPEN_MARGIN) {
    return NAVIGATION_AUTO_COLLAPSE_IDLE;
  }
  if (centerWidth < minWidth && !state.userOpened) {
    return { collapsed: true, userOpened: false };
  }
  return state;
}
