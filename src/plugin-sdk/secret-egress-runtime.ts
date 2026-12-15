import type { JobSecretEgress, SetupSecretEgressOptions } from "../secrets/job-egress.js";
import type {
  ConfiguredModelEgress,
  ConfiguredModelEgressOptions,
} from "../secrets/model-egress.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";

export type { ConfiguredModelEgress, ConfiguredModelEgressOptions };
export type { JobSecretEgress, SetupSecretEgressOptions };

const loadModelEgressRuntime = createLazyRuntimeModule(() => import("../secrets/model-egress.js"));
const loadJobEgressRuntime = createLazyRuntimeModule(() => import("../secrets/job-egress.js"));

export async function withSetupSecretEgress<T>(
  options: SetupSecretEgressOptions,
  run: (egress: JobSecretEgress) => Promise<T>,
): Promise<T> {
  return (await loadJobEgressRuntime()).withSetupSecretEgress(options, run);
}

export async function withConfiguredModelEgress<T>(
  options: ConfiguredModelEgressOptions,
  run: (egress: ConfiguredModelEgress) => Promise<T>,
): Promise<T> {
  return (await loadModelEgressRuntime()).withConfiguredModelEgress(options, run);
}
