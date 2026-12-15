export type FastModeUnsupportedStore = {
  entries(): Promise<readonly { key: string }[]>;
  register(key: string, value: { learnedAt: number }): Promise<unknown>;
};

export type FastModeUnsupportedAnswers = { known: Set<string>; unsaved: Set<string> };

export function createFastModeUnsupportedAnswers(): FastModeUnsupportedAnswers {
  return { known: new Set(), unsaved: new Set() };
}

export function createFastModeUnsupportedModels(params: {
  answers: FastModeUnsupportedAnswers;
  openStore: () => FastModeUnsupportedStore;
  warn: (message: string) => void;
}) {
  const { known, unsaved } = params.answers;
  let store: FastModeUnsupportedStore | undefined;
  const open = () => (store ??= params.openStore());
  const warn = (error: unknown) =>
    params.warn(`anthropic: fast-mode capability state: ${String(error)}`);
  const save = (modelId: string) => {
    unsaved.add(modelId);
    void Promise.resolve()
      .then(() => open().register(modelId, { learnedAt: Date.now() }))
      .then(() => unsaved.delete(modelId), warn);
  };
  let loaded: Promise<void> | undefined;
  const load = () =>
    (loaded ??= Promise.resolve()
      .then(() => open().entries())
      .then(
        (rows) => {
          for (const row of rows) {
            known.add(row.key);
            unsaved.delete(row.key);
          }
          for (const modelId of unsaved) {
            save(modelId);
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
      save(modelId);
    },
  };
}
