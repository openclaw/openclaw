export type FastModeUnsupportedStore = {
  entries(): Promise<readonly { key: string }[]>;
  register(key: string, value: { learnedAt: number }): Promise<unknown>;
};

export function createFastModeUnsupportedModels(params: {
  known: Set<string>;
  openStore: () => FastModeUnsupportedStore;
  warn: (message: string) => void;
}) {
  const { known } = params;
  let store: FastModeUnsupportedStore | undefined;
  const open = () => (store ??= params.openStore());
  const warn = (error: unknown) =>
    params.warn(`anthropic: fast-mode capability state: ${String(error)}`);
  let loaded: Promise<void> | undefined;
  const load = () =>
    (loaded ??= Promise.resolve()
      .then(() => open().entries())
      .then(
        (rows) => {
          for (const row of rows) {
            known.add(row.key);
          }
        },
        (error: unknown) => warn(error),
      ));
  return {
    ready: load,
    has: (modelId: string) => {
      void load();
      return known.has(modelId);
    },
    record: (modelId: string) => {
      if (known.has(modelId)) {
        return;
      }
      known.add(modelId);
      void Promise.resolve()
        .then(() => open().register(modelId, { learnedAt: Date.now() }))
        .catch(warn);
    },
  };
}
