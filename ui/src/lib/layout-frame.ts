type LayoutRead = () => (() => void) | void;

let pending = new Map<object, { read: LayoutRead; write?: ReturnType<LayoutRead> }>();
let active: typeof pending | undefined;
let frame = 0;

function flushLayout(): void {
  frame = 0;
  active = pending;
  pending = new Map();
  try {
    for (const task of active.values()) {
      task.write = task.read();
    }
    for (const task of active.values()) {
      task.write?.();
    }
  } finally {
    active = undefined;
  }
}

export function scheduleLayout(owner: object, read: LayoutRead): void {
  pending.set(owner, { read });
  frame ||= requestAnimationFrame(flushLayout);
}

export function cancelLayout(owner: object): void {
  active?.delete(owner);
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
