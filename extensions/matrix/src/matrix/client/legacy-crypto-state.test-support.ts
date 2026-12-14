export function julyLegacyCryptoStoreOptions(storageRootDir: string) {
  return {
    namespace: "legacy-crypto-migration",
    maxEntries: 10,
    env: { OPENCLAW_STATE_DIR: storageRootDir },
  };
}
