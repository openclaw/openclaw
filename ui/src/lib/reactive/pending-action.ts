import { action, affects, onSettled, refresh, type Refreshable } from "solid-js";

export type PendingActionOptions = {
  pending: Promise<unknown> | undefined;
  retired: Promise<void>;
  isCurrent: () => boolean;
  optimistic: () => void;
  targets?: readonly Refreshable<unknown>[];
  onError?: (error: unknown) => void;
};

export function createRetirementLifetime() {
  let current = Promise.withResolvers<void>();
  return {
    current: () => current.promise,
    dispose: () => current.resolve(),
    retire: () => {
      current.resolve();
      current = Promise.withResolvers<void>();
    },
  };
}

export function waitForSettled(retired: Promise<void>): Promise<void> {
  return Promise.race([
    new Promise<void>((resolve) => {
      onSettled(resolve);
    }),
    retired,
  ]);
}

export function createPendingAction() {
  return action(function* (options: PendingActionOptions) {
    try {
      if (options.isCurrent()) {
        options.optimistic();
        for (const target of options.targets ?? []) {
          affects(target);
        }
      }
      yield Promise.race([options.pending, options.retired]);
      const [first] = options.targets ?? [];
      if (first && options.targets && options.isCurrent()) {
        yield options.targets.length === 1
          ? refresh(first)
          : Promise.all(options.targets.map((target) => refresh(target)));
      }
    } catch (error) {
      if (!options.onError) {
        throw error;
      }
      if (options.isCurrent()) {
        options.onError(error);
      }
    }
  });
}
