export async function runBestEffortCleanup<T>(params: {
  cleanup: () => Promise<T>;
  onError?: (error: unknown) => void;
}): Promise<T | undefined> {
  try {
    return await params.cleanup();
  } catch (error) {
    try {
      params.onError?.(error);
    } catch {}
    return undefined;
  }
}
