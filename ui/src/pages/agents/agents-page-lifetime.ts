export function createAgentsPageLifetime() {
  let lifetime = Promise.withResolvers<void>();
  return {
    retired: () => lifetime.promise,
    retire() {
      lifetime.resolve();
      lifetime = Promise.withResolvers<void>();
    },
  };
}
