export function setProcessTimeout(callback: () => void, delayMs: number) {
  let decision: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => {
    decision = setTimeout(callback, 0);
  }, delayMs);
  return {
    clear() {
      clearTimeout(timer);
      clearTimeout(decision);
    },
    refresh() {
      clearTimeout(decision);
      decision = undefined;
      timer.refresh();
    },
  };
}
