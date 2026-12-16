type LayoutRead = () => (() => void) | void;

const pending = new Map<object, LayoutRead>();
let frame = 0;

function flushLayout(): void {
  frame = 0;
  const reads = [...pending.values()];
  pending.clear();
  const writes = reads.map((measure) => measure());
  for (const write of writes) {
    if (write) {
      write();
    }
  }
}

export function scheduleLayout(owner: object, read: LayoutRead): void {
  pending.set(owner, read);
  frame ||= requestAnimationFrame(flushLayout);
}

export function cancelLayout(owner: object): void {
  pending.delete(owner);
  if (frame && pending.size === 0) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
}

export function yieldAfterLayout(owner?: object): Promise<void> | undefined {
  // SAFETY: The native scheduler capability is checked before calling it below.
  const scheduler = (window as Window & { scheduler?: { yield(): Promise<void> } }).scheduler;
  if (document.hidden || !("chrome" in window) || !scheduler?.yield) {
    return undefined;
  }
  return new Promise<void>((resolve) => {
    scheduleLayout(owner ?? resolve, () => resolve(scheduler.yield()));
  });
}
