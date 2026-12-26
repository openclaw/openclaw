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
  stopped?: () => boolean;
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
  let readFailed = false;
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
          readFailed = false;
          if (known.size > knownBefore || !params.answers.settled) {
            params.answers.settled = true;
            publish();
          }
          return true;
        },
        (error: unknown) => {
          loaded = undefined;
          if (!readFailed && !params.stopped?.()) {
            readFailed = true;
            warn(error);
          }
          return false;
        },
      ));
  return {
    live,
    ready: load,
    saveUnsaved: () => {
      if (!params.stopped?.()) {
        for (const modelId of unsaved) {
          save(modelId, () => {});
        }
      }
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
