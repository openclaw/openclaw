import { AsyncLocalStorage } from "node:async_hooks";

type SaveRemoteMedia = typeof import("./fetch.js").saveRemoteMedia;
type RemoteMediaOptions = Parameters<SaveRemoteMedia>[0];

type StoreRemoteFixtureOptions = {
  url: string;
  lookupFn?: RemoteMediaOptions["lookupFn"];
  onMatch?: (url: string) => void;
};

type StoreRemoteFixtureScope = StoreRemoteFixtureOptions & { active: boolean };
const storeRemoteFixture = new AsyncLocalStorage<StoreRemoteFixtureScope>();
let activeScopes = 0;

export async function withStoreRemoteFixture<T>(
  options: StoreRemoteFixtureOptions,
  run: () => Promise<T>,
): Promise<T> {
  const scope = { ...options, active: true };
  activeScopes += 1;
  try {
    return await storeRemoteFixture.run(scope, run);
  } finally {
    scope.active = false;
    activeScopes -= 1;
  }
}

export function disposeStoreRemoteFixtures(): void {
  if (activeScopes !== 0) {
    throw new Error("Store remote fixtures are still active");
  }
  storeRemoteFixture.disable();
}

export function wrapStoreSaveRemoteMedia(save: SaveRemoteMedia): SaveRemoteMedia {
  return (options) => {
    const scope = storeRemoteFixture.getStore();
    if (!scope?.active || options.url !== scope.url) {
      return save(options);
    }
    if (options.lookupFn !== undefined || options.ssrfPolicy !== undefined) {
      throw new Error("Store fixture unexpectedly received an existing routing policy");
    }
    scope.onMatch?.(options.url);
    return save({
      ...options,
      ...(scope.lookupFn ? { lookupFn: scope.lookupFn } : {}),
      ssrfPolicy: { allowedOrigins: [new URL(scope.url).origin] },
    });
  };
}
