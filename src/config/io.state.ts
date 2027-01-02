import { createDedupeCache } from "../infra/dedupe.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";

const CONFIG_IO_WARNING_CACHE_MAX_SIZE = 4096;

export const loggedInvalidConfigs = createDedupeCache({
  ttlMs: 0,
  maxSize: CONFIG_IO_WARNING_CACHE_MAX_SIZE,
});

export const loggedConfigWarningFingerprints = new Map<string, string>();

export const warnedFutureTouchedVersions = createDedupeCache({
  ttlMs: 0,
  maxSize: CONFIG_IO_WARNING_CACHE_MAX_SIZE,
});

export function setBoundedConfigIoWarningEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  pruneMapToMaxSize(map, CONFIG_IO_WARNING_CACHE_MAX_SIZE);
}

export function restoreLoggedConfigWarningFingerprint(
  configPath: string,
  previousWarningFingerprint: string | undefined,
): void {
  if (previousWarningFingerprint === undefined) {
    loggedConfigWarningFingerprints.delete(configPath);
  } else {
    setBoundedConfigIoWarningEntry(
      loggedConfigWarningFingerprints,
      configPath,
      previousWarningFingerprint,
    );
  }
}
