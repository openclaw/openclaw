import { action, createOptimistic } from "solid-js";

export function createApprovalDecisionPresentation() {
  const [deciding, setDeciding] = createOptimistic(false);
  let lifetime = Promise.withResolvers<void>();
  const present = action(function* (completion: Promise<void>) {
    setDeciding(true);
    yield completion;
  });
  return {
    deciding,
    async run(pending: void | Promise<void>) {
      const completion = Promise.race([pending, lifetime.promise]);
      await Promise.resolve();
      return present(completion);
    },
    retire: () => {
      lifetime.resolve();
      lifetime = Promise.withResolvers<void>();
    },
  };
}
