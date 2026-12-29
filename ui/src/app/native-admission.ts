export const NATIVE_ADMISSION_TIMEOUT_CODE = "NATIVE_ADMISSION_TIMEOUT";

export function releaseNativeTimeoutForBrowserSignIn(gateway: {
  readonly snapshot: { readonly lastErrorCode: string | null };
  releaseDeferredConnection?: () => void;
}): void {
  if (gateway.snapshot.lastErrorCode === NATIVE_ADMISSION_TIMEOUT_CODE) {
    gateway.releaseDeferredConnection?.();
  }
}
