type StopOptions = { keepTemp?: boolean; preserveToDir?: string };

export async function runQaGatewayFixture<T>(
  body: () => Promise<T>,
  ...cleanups: Array<() => unknown>
): Promise<T> {
  const errors: unknown[] = [];
  const bodyResult = (async () => body())();
  for (const phase of [() => bodyResult, ...cleanups]) {
    try {
      await phase();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1 && errors[0] instanceof Error) {
    throw errors[0];
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "QA gateway fixture failed");
  }
  return bodyResult;
}

export async function stopQaGatewayFixture(
  owner: {
    stop(options?: StopOptions): Promise<{ errors: unknown[] }>;
  },
  options?: StopOptions,
): Promise<void> {
  const { errors } = await owner.stop(options);
  if (errors.length) {
    throw new AggregateError(errors, "QA gateway fixture cleanup failed");
  }
}

export async function runCleanups(cleanups: Array<() => Promise<void>>, message: string) {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).toReversed()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, message);
  }
}
