import { createSharedEventObserver } from "./listener.ts";

const observeLoadingDone = createSharedEventObserver("loadingdone");

export function observeFontLoading(fonts: FontFaceSet | undefined, notify: () => void) {
  if (!fonts) {
    return () => {};
  }
  return observeLoadingDone(fonts, () => notify());
}
