import {
  configureFsSafeNative,
  getFsSafeNativeConfig,
  type FsSafeNativeMode,
} from "@openclaw/fs-safe/config";

export async function withWorkerFsSafeNativeMode<T>(
  mode: FsSafeNativeMode,
  operation: () => T | Promise<T>,
): Promise<T> {
  const previous = getFsSafeNativeConfig();
  configureFsSafeNative({ mode });
  try {
    return await operation();
  } finally {
    configureFsSafeNative(previous);
  }
}
