import { createLazyRuntimeSurface } from "openclaw/plugin-sdk/lazy-runtime";

let hasBrowserNodeHostWork: (() => boolean) | undefined;

export const loadBrowserRegistrationRuntimeModule = createLazyRuntimeSurface(
  () => import("./register.runtime.js"),
  (runtime) => {
    hasBrowserNodeHostWork = runtime.hasBrowserNodeHostWork;
    return runtime;
  },
);

export function hasActiveBrowserRuntimeWork(): boolean {
  return (
    loadBrowserRegistrationRuntimeModule.peek() !== undefined &&
    hasBrowserNodeHostWork?.() !== false
  );
}
