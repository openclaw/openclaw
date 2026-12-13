import { createSharedEventObserver } from "./listener.ts";

export const observeWindowResize: (target: Window, callback: () => void) => () => void =
  createSharedEventObserver("resize");
