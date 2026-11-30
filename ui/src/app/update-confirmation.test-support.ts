import { afterEach, beforeEach, vi } from "vitest";
import type { UpdateAvailable } from "../api/types.ts";
import { installDialogPolyfill } from "../test-helpers/modal-dialog.ts";
import { restorePropertyDescriptor } from "../test-helpers/property-descriptor.ts";
import { createStorageMock } from "../test-helpers/storage.ts";

export const UPDATE_AVAILABLE: UpdateAvailable = {
  channel: "stable",
  currentVersion: "1.0.0",
  latestVersion: "2.0.0",
};

export function installUpdateDialogHooks() {
  let restoreDialogPolyfill: () => void;
  let originalWebkit: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    restoreDialogPolyfill = installDialogPolyfill();
    originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit");
  });

  afterEach(() => {
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    document.body.replaceChildren();
    restoreDialogPolyfill();
    restorePropertyDescriptor(window, "webkit", originalWebkit);
    vi.unstubAllGlobals();
  });
}
