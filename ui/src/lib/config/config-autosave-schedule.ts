import type { RuntimeConfigState } from "./config-state-model.ts";

export function createConfigAutoSaveSchedule(
  state: RuntimeConfigState,
  delayMs: number,
  publish: () => void,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let trailing = false;
  const sync = () => {
    const scheduled = timer !== null || trailing;
    if (state.configAutoSaveScheduled !== scheduled) {
      state.configAutoSaveScheduled = scheduled;
      queueMicrotask(publish);
    }
  };
  return {
    get timerPending() {
      return timer !== null;
    },
    get trailing() {
      return trailing;
    },
    start(run: () => void) {
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        run();
        sync();
      }, delayMs);
      sync();
    },
    stopTimer(): boolean {
      if (!timer) {
        return false;
      }
      clearTimeout(timer);
      timer = null;
      sync();
      return true;
    },
    setTrailing(next: boolean) {
      trailing = next;
      sync();
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      trailing = false;
      sync();
    },
  };
}
