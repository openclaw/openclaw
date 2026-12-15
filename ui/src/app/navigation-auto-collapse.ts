const COMPOSER_FULL_TOOLBAR_MIN_WIDTH = 560;
const CENTER_COLUMN_GUTTERS = 40;

const CENTER_COLUMN_MIN_WIDTH = COMPOSER_FULL_TOOLBAR_MIN_WIDTH + CENTER_COLUMN_GUTTERS;
const CENTER_COLUMN_REOPEN_WIDTH = CENTER_COLUMN_MIN_WIDTH + 32;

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
): NavigationAutoCollapse {
  if (centerWidth === null || preferenceCollapsed || centerWidth >= CENTER_COLUMN_REOPEN_WIDTH) {
    return NAVIGATION_AUTO_COLLAPSE_IDLE;
  }
  if (centerWidth < CENTER_COLUMN_MIN_WIDTH && !state.userOpened) {
    return { collapsed: true, userOpened: false };
  }
  return state;
}
