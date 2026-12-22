import {
  admitNodeOnlyTrialRetirement,
  retireNodeOnlyPendingTrial,
} from "../../update/installation-identity.js";
import type { Trial } from "../../update/store.js";
import type { UpdateActivation } from "./update-command-execution.js";
import type { MutableUpdateExecutionParams } from "./update-command-execution.types.js";
import { withMutableUpdateForwardScope } from "./update-command-mutable-signals.js";
import { createPackageUpdateActivationOptions } from "./update-command-package-activation.js";
import {
  runPackageInstallUpdate,
  type PackageInstallUpdateParams,
} from "./update-command-package.js";

export type NodePackageUpdateParams = Extract<
  MutableUpdateExecutionParams,
  { updateInstallKind: "package" }
>;

export async function activateNodePackage(
  params: NodePackageUpdateParams,
  activation: UpdateActivation,
) {
  const { opts, updateStepTimeoutMs } = params;
  const { recordPhase, assertCurrent: assertExecutionCurrent } = params.executionGuards;
  const {
    stagedPluginAdmission,
    deferredFamilyPreparation,
    preflightPlugins,
    installOptions,
    validateCandidate,
  } = activation;
  let nodeOnlyTrial: Trial | undefined;
  if (!stagedPluginAdmission && !deferredFamilyPreparation) {
    await preflightPlugins(params.packageTargetVersion ?? null);
  }
  if (!deferredFamilyPreparation) {
    await activation.inspectService();
  }
  if (!stagedPluginAdmission && !deferredFamilyPreparation) {
    await activation.prepare();
  }
  const packageUpdate: PackageInstallUpdateParams = {
    ...installOptions,
    requirePackageReplacement: params.managedServiceRoot !== undefined,
    reapplyLocalOverrides: opts.reapplyLocalOverrides,
    tag: params.tag,
    installSpec: params.packageInstallSpec ?? undefined,
    timeoutMs: updateStepTimeoutMs,
    workTimeoutMs: params.timeoutMs ?? null,
    installEnv: params.packageInstallEnv,
    installTarget: params.packageInstallTarget,
    validateCandidate,
    beforeActivate: () =>
      activation.beforeActivate((env) => {
        nodeOnlyTrial = admitNodeOnlyTrialRetirement(opts.run?.nodeOnlyTrial, env);
      }),
    ...createPackageUpdateActivationOptions({
      run: opts.run,
      runtime: params.packageActivationRuntime,
      assertCurrent: assertExecutionCurrent,
    }),
    managedServiceEnv: activation.serviceEnv,
    async onTransaction(transaction) {
      await activation.onTransaction(transaction);
      const trial = nodeOnlyTrial;
      if (trial) {
        const env = activation.env;
        transaction.afterVerifiedCommit = () => retireNodeOnlyPendingTrial(trial, env);
      }
    },
    onPackageRelease: (r) => recordPhase("activating", { origin: { packageRelease: r } }),
  };
  return await withMutableUpdateForwardScope(opts, () =>
    params.stagedPackage
      ? params.stagedPackage.run(packageUpdate)
      : runPackageInstallUpdate(packageUpdate),
  );
}
