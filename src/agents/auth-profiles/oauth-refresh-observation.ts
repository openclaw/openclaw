import { retainCurrentWorkerNativeSection } from "@openclaw/worker-runtime/worker";

export function beginOAuthRefreshObservation() {
  return { finish: retainCurrentWorkerNativeSection() };
}
