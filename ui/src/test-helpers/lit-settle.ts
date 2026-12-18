type UpdatingElement = { updateComplete: Promise<boolean> };

const MIN_DRAIN_ROUNDS = 5;
const MAX_UPDATE_CYCLES = 50;
const SETTLED_ROUNDS_REQUIRED = 2;

export async function settleLitElement(element: UpdatingElement): Promise<void> {
  let settledRounds = 0;
  for (let cycle = 1; cycle <= MAX_UPDATE_CYCLES; cycle += 1) {
    await Promise.resolve();
    settledRounds = (await element.updateComplete) ? settledRounds + 1 : 0;
    if (cycle >= MIN_DRAIN_ROUNDS && settledRounds >= SETTLED_ROUNDS_REQUIRED) {
      return;
    }
  }
  throw new Error(
    `Lit element still scheduling updates after ${MAX_UPDATE_CYCLES} cycles; it is likely in a render loop.`,
  );
}

export async function settleLitElements(elements: Iterable<UpdatingElement>): Promise<void> {
  for (const element of elements) {
    await settleLitElement(element);
  }
}
