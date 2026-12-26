export type FastModeUnsupportedStore = {
  entries(): Promise<readonly { key: string }[]>;
  register(key: string, value: { learnedAt: number }): Promise<unknown>;
};

export type FastModeUnsupportedAnswers = {
  known: Set<string>;
  unsaved: Set<string>;
  saving: Set<string>;
  settled: boolean;
  changed: Set<() => void>;
};

export function createFastModeUnsupportedAnswers(): FastModeUnsupportedAnswers {
  return {
    known: new Set(),
    unsaved: new Set(),
    saving: new Set(),
    settled: false,
    changed: new Set(),
  };
}

export function createFastModeUnsupportedModels(params: {
  answers: FastModeUnsupportedAnswers;
  openStore: () => FastModeUnsupportedStore;
  warn: (message: string) => void;
}) {
  const { known, unsaved, saving, changed } = params.answers;
  const publish = () => changed.forEach((notify) => notify());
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
  const settle = (learned: boolean) => {
    if (learned || !params.answers.settled) {
      params.answers.settled = true;
      publish();
    }
  };
  const load = () =>
    (loaded ??= Promise.resolve()
      .then(() => open().entries())
      .then(
        (rows) => {
          const knownBefore = known.size;
          for (const row of rows) {
            known.add(row.key);
            unsaved.delete(row.key);
          }
          settle(known.size > knownBefore);
          return true;
        },
        (error: unknown) => {
          warn(error);
          if (live()) {
            settle(false);
          }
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
    settled: () => params.answers.settled,
    has: (modelId: string) => known.has(modelId),
    record: (modelId: string) => {
      if (known.has(modelId)) {
        return;
      }
      known.add(modelId);
      unsaved.add(modelId);
      save(modelId, warn);
      publish();
    },
  };
}
