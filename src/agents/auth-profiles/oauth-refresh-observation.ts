import { retainCurrentWorkerNativeSection } from "@openclaw/worker-runtime/worker";

export class OAuthRefreshObserverTimeoutError extends Error {}

export function beginOAuthRefreshObservation() {
  return { finish: retainCurrentWorkerNativeSection() };
}
