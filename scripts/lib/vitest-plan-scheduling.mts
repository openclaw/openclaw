import { isConstrainedCiCheckHost } from "./local-check-runtime.mts";

export const MAX_CI_VITEST_PLAN_CONCURRENCY = 2;

export function resolveCiVitestPlanConcurrency(
  count: number,
  resources: {
    logicalCpuCount: number;
    totalMemoryBytes: number;
    memoryCapacityBytes?: number | null;
  },
  requested = MAX_CI_VITEST_PLAN_CONCURRENCY,
) {
  return Math.min(
    count,
    requested,
    isConstrainedCiCheckHost(resources) ? 1 : MAX_CI_VITEST_PLAN_CONCURRENCY,
  );
}

export async function runVitestPlans<T>(
  plans: readonly T[],
  options: {
    concurrency: number;
    isExclusive?: (plan: T) => boolean;
    shouldStop: () => boolean;
    run: (plan: T, index: number, lane: number) => Promise<void>;
  },
) {
  if (plans.length === 0) {
    return;
  }
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("Vitest plan concurrency must be a positive integer");
  }
  let next = 0;
  const errors: unknown[] = [];
  while (next < plans.length && !options.shouldStop()) {
    const first = next;
    const exclusive = options.isExclusive?.(plans[first]!) === true;
    let end = first + 1;
    if (!exclusive) {
      while (end < plans.length && !options.isExclusive?.(plans[end]!)) {
        end += 1;
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(exclusive ? 1 : options.concurrency, end - first) },
        async (_, lane) => {
          while (next < end && errors.length === 0 && !options.shouldStop()) {
            const index = next++;
            try {
              await options.run(plans[index]!, index, lane);
            } catch (error) {
              errors.push(error);
            }
          }
        },
      ),
    );
    if (errors.length > 0) {
      throw new AggregateError(errors, String(errors[0]));
    }
  }
}

export function resolveCiNodeTestResources(
  resources: { logicalCpuCount: number; totalMemoryBytes: number },
  cpuBudget: string | undefined,
) {
  if (!cpuBudget) {
    return resources;
  }
  const budget = Number(cpuBudget);
  if (!Number.isSafeInteger(budget) || budget < 1) {
    throw new Error("Node test CPU budget must be a positive integer");
  }
  return { ...resources, logicalCpuCount: Math.min(resources.logicalCpuCount, budget) };
}
