import type { RuntimeConfigState } from "./config-state-model.ts";

const CONFIG_SAVED_NOTICE_MS = 2_000;

export function createConfigSavedNotice(state: RuntimeConfigState, publish: () => void) {
  let seenReceipts = state.configSaveReceipts;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    sync() {
      if (state.configSaveReceipts === seenReceipts) {
        return;
      }
      seenReceipts = state.configSaveReceipts;
      state.configSavedNotice = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        state.configSavedNotice = false;
        publish();
      }, CONFIG_SAVED_NOTICE_MS);
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}
