export type FastModeUnsupportedStore = {
  entries(): Promise<readonly { key: string }[]>;
  register(key: string, value: { learnedAt: number }): Promise<unknown>;
};

/** Answers shared by every registration: `unsaved` ids have no saved row yet, `saving` ids a write in flight. */
export type FastModeUnsupportedAnswers = {
  known: Set<string>;
  unsaved: Set<string>;
  saving: Set<string>;
};

export function createFastModeUnsupportedAnswers(): FastModeUnsupportedAnswers {
  return { known: new Set(), unsaved: new Set(), saving: new Set() };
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
  /** A retired registration's plugin runtime refuses to open its store, so it is no longer live. */
  const live = () => {
    try {
      params.openStore();
      return true;
    } catch {
      return false;
    }
  };
  let loaded: Promise<boolean> | undefined;
  const load = () =>
    (loaded ??= Promise.resolve()
      .then(() => open().entries())
      .then(
        (rows) => {
          for (const row of rows) {
            known.add(row.key);
            unsaved.delete(row.key);
          }
          return true;
        },
        (error: unknown) => {
          warn(error);
          return false;
        },
      ));
  return {
    /** Resolves whether this registration's store loaded and is still live; each call retries unsaved answers quietly. */
    ready: () =>
      load().then((readable) => {
        for (const modelId of unsaved) {
          save(modelId, () => {});
        }
        return readable && live();
      }),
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
