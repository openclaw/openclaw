export type FastModeUnsupportedStore = {
  entries(): Promise<readonly { key: string }[]>;
  register(key: string, value: { learnedAt: number }): Promise<unknown>;
};

export type FastModeUnsupportedAnswers = {
  known: Set<string>;
  unsaved: Set<string>;
  saving: Set<string>;
  read: boolean;
};

export function createFastModeUnsupportedAnswers(): FastModeUnsupportedAnswers {
  return { known: new Set(), unsaved: new Set(), saving: new Set(), read: false };
}

export function createFastModeUnsupportedModels(params: {
  answers: FastModeUnsupportedAnswers;
  openStore: () => FastModeUnsupportedStore;
  warn: (message: string) => void;
}) {
  const { known, unsaved, saving } = params.answers;
  let store: FastModeUnsupportedStore | undefined;
  const open = () => (store ??= params.openStore());
  const warn = (error: unknown) =>
    params.warn(`anthropic: fast-mode capability state: ${String(error)}`);
  const save = (modelId: string, onError: (error: unknown) => void) => {
    if (saving.has(modelId)) {
      return;
    }
    saving.add(modelId);
    void Promise.resolve()
      .then(() => open().register(modelId, { learnedAt: Date.now() }))
      .then(() => unsaved.delete(modelId), onError)
      .finally(() => saving.delete(modelId));
  };
  const live = () => {
    try {
      params.openStore();
      return true;
    } catch {
      return false;
    }
  };
  let loaded: Promise<boolean> | undefined;
  let failed = false;
  const load = () =>
    (loaded ??= Promise.resolve()
      .then(() => open().entries())
      .then(
        (rows) => {
          for (const row of rows) {
            known.add(row.key);
            unsaved.delete(row.key);
          }
          params.answers.read = true;
          return true;
        },
        (error: unknown) => {
          failed = true;
          warn(error);
          return false;
        },
      ));
  return {
    live,
    ready: async () => {
      if (!live()) {
        return false;
      }
      const readable = await load();
      for (const modelId of unsaved) {
        save(modelId, () => {});
      }
      return readable && live();
    },
    settled: () => failed || params.answers.read,
    has: (modelId: string) => {
      void load();
      return known.has(modelId);
    },
    record: (modelId: string) => {
      if (known.has(modelId)) {
        return;
      }
      known.add(modelId);
      unsaved.add(modelId);
      save(modelId, warn);
    },
  };
}
