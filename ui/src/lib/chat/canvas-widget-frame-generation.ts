let generation = 0;

export function getCanvasWidgetFrameConnectionGeneration(): number {
  return generation;
}

export function bumpCanvasWidgetFrameConnectionGeneration(): void {
  generation += 1;
}
