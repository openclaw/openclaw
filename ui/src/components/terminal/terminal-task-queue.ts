export class TerminalTaskQueue {
  private tail: Promise<void> = Promise.resolve();
  private generation = 0;

  enqueue(task: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    const generation = this.generation;
    const isCurrent = () => generation === this.generation;
    const run = () => (isCurrent() ? task(isCurrent) : Promise.resolve());
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => {});
    return next;
  }

  reset(): void {
    this.generation += 1;
  }
}
