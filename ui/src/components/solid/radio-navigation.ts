const RADIO_KEY_STEPS: Partial<Record<string, number>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

export function nextRadio<T extends HTMLElement>(
  event: KeyboardEvent,
  radios: readonly T[],
): T | undefined {
  const current = radios.findIndex((radio) => radio === event.target);
  if (current < 0 || radios.length === 0) {
    return undefined;
  }
  if (event.key === "Home") {
    return radios[0];
  }
  if (event.key === "End") {
    return radios[radios.length - 1];
  }
  let step = RADIO_KEY_STEPS[event.key];
  if (step === undefined) {
    return undefined;
  }
  if (
    (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
    getComputedStyle(radios[current]!).direction === "rtl"
  ) {
    step = -step;
  }
  return radios[(current + step + radios.length) % radios.length];
}
