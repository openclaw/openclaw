import type { ApplicationGateway } from "./gateway.ts";

export function releaseNativeForBrowserSignIn(gateway: ApplicationGateway): void {
  if (gateway.snapshot.nativeAdmission === "recovery") {
    gateway.releaseDeferredConnection?.();
  }
}
