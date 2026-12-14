import pMap from "p-map";

export async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
): Promise<T[]> {
  const inFlight = new Set<Promise<T>>();
  try {
    return await pMap(
      tasks,
      (task) => {
        const run = Promise.resolve().then(task);
        inFlight.add(run);
        void run.then(
          () => inFlight.delete(run),
          () => inFlight.delete(run),
        );
        return run;
      },
      {
        concurrency: Math.max(1, Math.floor(limit)),
        stopOnError: true,
      },
    );
  } catch (error) {
    await Promise.allSettled(inFlight);
    throw error;
  }
}
