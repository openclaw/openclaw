export type LazyPromiseLoader<T> = {
  load: () => Promise<T>;
  peek: () => Promise<T> | undefined;
  clear: () => void;
};

export function getOrCreatePromise<K, V>(
  cache: Map<K, Promise<V>>,
  key: K,
  create: () => Promise<V>,
  options: {
    cacheRejections?: boolean;
    evictOnSettled?: boolean;
  } = {},
): Promise<V> {
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const created = create();
  cache.set(key, created);
  const evict = () => {
    if (cache.get(key) === created) {
      cache.delete(key);
    }
  };
  if (options.evictOnSettled === true) {
    void created.then(evict, evict);
  } else if (options.cacheRejections === false) {
    void created.catch(evict);
  }
  return created;
}

type LazyPromiseLoaderOptions = {
  cacheRejections?: boolean;
};

export function createLazyPromiseLoader<T>(
  load: () => T | Promise<T>,
  options: LazyPromiseLoaderOptions = {},
): LazyPromiseLoader<T> {
  let promise: Promise<T> | undefined;

  const createPromise = (): Promise<T> => {
    const loaded = Promise.resolve().then(load);
    if (options.cacheRejections !== true) {
      void loaded.catch(() => {
        if (promise === loaded) {
          promise = undefined;
        }
      });
    }
    return loaded;
  };

  return {
    load(): Promise<T> {
      promise ??= createPromise();
      return promise;
    },
    peek(): Promise<T> | undefined {
      return promise;
    },
    clear(): void {
      promise = undefined;
    },
  };
}

export function createLazyPromise<T>(
  load: () => T | Promise<T>,
  options?: LazyPromiseLoaderOptions,
): () => Promise<T> {
  const loader = createLazyPromiseLoader(load, options);
  return () => loader.load();
}

export function createLazyImportLoader<T>(load: () => Promise<T>): LazyPromiseLoader<T> {
  return createLazyPromiseLoader(load);
}
