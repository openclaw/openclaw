export function shellContentStyle(state: {
  newSession: boolean;
  mobileNavLayout: boolean;
  floatingHeader: boolean;
  nativeWebChrome: boolean;
  readOnlyConfigNotice: boolean;
  browserRestoreWidth: number;
  sessionRoute: boolean;
}) {
  const clearTopbar =
    state.newSession &&
    state.mobileNavLayout &&
    !state.floatingHeader &&
    !state.nativeWebChrome &&
    !state.readOnlyConfigNotice;
  return {
    "grid-row": clearTopbar ? "topbar-start / content-end" : undefined,
    "border-top": clearTopbar ? "var(--shell-topbar-height) solid transparent" : undefined,
    "transition-property":
      state.browserRestoreWidth || state.sessionRoute ? "margin-bottom" : undefined,
  };
}
