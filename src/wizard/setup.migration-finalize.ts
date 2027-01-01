import path from "node:path";
import { formatRecoveryCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { writeMigrationReport } from "../plugin-sdk/migration-runtime.js";
import { summarizeMigrationItems } from "../plugin-sdk/migration.js";
import type {
  MigrationApplyResult,
  MigrationConfigRuntime,
  MigrationPlan,
  MigrationProviderContext,
  MigrationProviderPlugin,
} from "../plugins/types.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";
import {
  buildSetupMigrationPhasePlan,
  mergeSetupMigrationPhaseResults,
  type SetupMigrationPromotionOutcome,
  type SetupMigrationPromotionResume,
} from "./setup.migration-stage.js";

type SetupMigrationImportOutcome = SetupMigrationPromotionOutcome & {
  acknowledgePromotion?: () => Promise<void>;
};

export function assertDeferredMigrationApplyContract(
  provider: MigrationProviderPlugin,
  plan: MigrationPlan,
): void {
  if (
    plan.items.some((item) => item.applyPhase === "after-promotion" && item.status === "planned") &&
    provider.deferredApply?.retrySafe !== true
  ) {
    throw new Error(
      `Migration provider "${provider.id}" cannot defer activation during onboarding because it does not declare retry-safe deferred apply.`,
    );
  }
}

function deferredRetryInstruction(
  providerId: string,
  cli = formatRecoveryCommand("openclaw"),
): string {
  return `Some post-promotion migration activation steps are still pending. Retry only those steps with ${cli} onboard --flow import --import-from ${providerId}.`;
}

function deferredMigrationFailure(plan: MigrationPlan, error: unknown): MigrationApplyResult {
  const reason = formatErrorMessage(error);
  const items = plan.items.map((item) =>
    item.applyPhase === "after-promotion" && (item.status === "planned" || item.status === "error")
      ? { ...item, status: "warning" as const, reason }
      : item,
  );
  return {
    ...plan,
    items,
    summary: summarizeMigrationItems(items),
  };
}

const COMPLETED_AFTER_PROMOTION_REASON = "completed after promotion";

function isCompletedDeferredMigrationItem(item: MigrationPlan["items"][number]): boolean {
  return item.status === "migrated" || item.deferredCompletion === true;
}

function buildPendingDeferredMigrationPlan(
  plan: MigrationPlan,
  result: MigrationApplyResult | undefined,
): MigrationPlan {
  const completedItemIds = new Set(
    result?.items
      .filter(
        (item) => item.applyPhase === "after-promotion" && isCompletedDeferredMigrationItem(item),
      )
      .map((item) => item.id),
  );
  const deferredPlan = buildSetupMigrationPhasePlan(plan, "after-promotion");
  const items = deferredPlan.items.map((item) =>
    completedItemIds.has(item.id)
      ? {
          ...item,
          status: "skipped" as const,
          reason: COMPLETED_AFTER_PROMOTION_REASON,
          deferredCompletion: true as const,
        }
      : item,
  );
  return { ...deferredPlan, items, summary: summarizeMigrationItems(items) };
}

function withoutRetryGuidance(
  result: MigrationApplyResult,
  messages: readonly string[],
): MigrationApplyResult {
  const keep = (message: string) => !messages.includes(message);
  return {
    ...result,
    warnings: result.warnings?.filter(keep),
    nextSteps: result.nextSteps?.filter(keep),
  };
}

function mergeDeferredMigrationResults(
  previous: MigrationApplyResult | undefined,
  next: MigrationApplyResult,
): MigrationApplyResult {
  if (!previous) {
    return next;
  }
  const previousById = new Map(previous.items.map((item) => [item.id, item]));
  const items = next.items.map((item) =>
    item.status === "skipped" && item.reason === COMPLETED_AFTER_PROMOTION_REASON
      ? (previousById.get(item.id) ?? item)
      : item,
  );
  return {
    ...next,
    items,
    summary: summarizeMigrationItems(items),
    warnings: [...new Set([...(previous.warnings ?? []), ...(next.warnings ?? [])])],
    nextSteps: [...new Set([...(previous.nextSteps ?? []), ...(next.nextSteps ?? [])])],
  };
}

function hasPendingDeferredMigrationItems(
  plan: MigrationPlan,
  result: MigrationApplyResult | undefined,
): boolean {
  const resultById = new Map(result?.items.map((item) => [item.id, item]));
  return plan.items.some(
    (item) =>
      item.applyPhase === "after-promotion" &&
      item.status === "planned" &&
      !isCompletedDeferredMigrationItem(resultById.get(item.id) ?? item),
  );
}

async function createPromotionConfigRuntime(
  config: OpenClawConfig,
): Promise<MigrationConfigRuntime> {
  const { mutateConfigFile } = await import("../config/mutate.js");
  let currentConfig = structuredClone(config);
  return {
    current: () => currentConfig,
    async mutateConfigFile(mutation) {
      const result = await mutateConfigFile(mutation);
      currentConfig = structuredClone(result.nextConfig);
      return result;
    },
  };
}

export async function finalizeSetupMigrationPromotion(params: {
  provider: MigrationProviderPlugin;
  resume: SetupMigrationPromotionResume;
  config: OpenClawConfig;
  stateDir: string;
  logger: MigrationProviderContext["logger"];
  prompter: WizardPrompter;
  formatMigrationResult: (result: MigrationApplyResult) => string[];
}): Promise<SetupMigrationImportOutcome> {
  const { continuation } = params.resume;
  const reportDir = path.dirname(params.resume.journalPath);
  await params.resume.copyReportArtifacts();

  const configRuntime = await createPromotionConfigRuntime(params.config);
  let deferredResult = continuation.deferredResult;
  if (hasPendingDeferredMigrationItems(continuation.plan, deferredResult)) {
    let retryGuidance: readonly string[] = [];
    const deferredPlan = buildPendingDeferredMigrationPlan(continuation.plan, deferredResult);
    let preparation:
      | Awaited<ReturnType<NonNullable<MigrationProviderPlugin["prepareApply"]>>>
      | undefined;
    let retryResult: MigrationApplyResult;
    try {
      retryGuidance = (await params.provider.deferredApply?.retryGuidance?.()) ?? [];
      const deferredContext: MigrationProviderContext = {
        config: params.config,
        configRuntime,
        stateDir: params.stateDir,
        logger: params.logger,
        reportDir,
        ...(continuation.source ? { source: continuation.source } : {}),
        ...(continuation.includeSecrets !== undefined
          ? { includeSecrets: continuation.includeSecrets }
          : {}),
        ...(continuation.providerOptions ? { providerOptions: continuation.providerOptions } : {}),
        overwrite: false,
      };
      preparation = await params.provider.prepareApply?.(deferredContext);
      retryResult = await params.provider.apply(deferredContext, deferredPlan);
      if (hasPendingDeferredMigrationItems(continuation.plan, retryResult)) {
        retryResult = deferredMigrationFailure(
          retryResult,
          "activation did not complete every deferred item",
        );
      }
    } catch (error) {
      retryResult = deferredMigrationFailure(deferredPlan, error);
    } finally {
      await preparation?.dispose?.();
    }
    const previous =
      deferredResult &&
      withoutRetryGuidance(deferredResult, [
        deferredRetryInstruction(continuation.plan.providerId, "openclaw"),
        ...retryGuidance,
      ]);
    deferredResult = mergeDeferredMigrationResults(previous, retryResult);
    await params.resume.saveDeferredResult(withoutRetryGuidance(deferredResult, retryGuidance));
  }

  const hasPendingActivation = hasPendingDeferredMigrationItems(continuation.plan, deferredResult);
  if (hasPendingActivation && deferredResult) {
    const retry = deferredRetryInstruction(continuation.plan.providerId);
    deferredResult = {
      ...deferredResult,
      warnings: [...new Set([...(deferredResult.warnings ?? []), retry])],
      nextSteps: [...new Set([retry, ...(deferredResult.nextSteps ?? [])])],
    };
  }
  const finalResult = mergeSetupMigrationPhaseResults({
    plan: continuation.plan,
    staged: continuation.stagedResult,
    ...(deferredResult ? { deferred: deferredResult } : {}),
  });
  const doctor = formatRecoveryCommand("openclaw doctor");
  const formatStep = params.provider.formatDoctorNextStep;
  const doctorStep = formatStep?.(doctor);
  if (formatStep && doctorStep && finalResult.nextSteps) {
    const legacy = formatStep("openclaw doctor");
    finalResult.nextSteps = [
      ...new Set(finalResult.nextSteps.map((step) => (step === legacy ? doctorStep : step))),
    ];
  }
  finalResult.reportDir = reportDir;
  await writeMigrationReport(finalResult, {
    title: `${continuation.providerLabel} Migration Report`,
  });

  if (!hasPendingActivation) {
    await params.resume.complete();
  }
  await params.resume.cleanup();
  const displayResult =
    !continuation.continueOnboarding && doctorStep
      ? { ...finalResult, nextSteps: finalResult.nextSteps?.filter((step) => step !== doctorStep) }
      : finalResult;
  await params.prompter.note(
    params.formatMigrationResult(displayResult).join("\n"),
    t("wizard.migration.appliedTitle"),
  );
  if (!continuation.continueOnboarding) {
    await params.prompter.outro(t("wizard.migration.complete", { command: doctor }));
  } else {
    await params.prompter.note(
      t("wizard.migration.continuing"),
      t("wizard.migration.appliedTitle"),
    );
  }
  if (!hasPendingActivation) {
    Object.defineProperty(continuation.outcome, "acknowledgePromotion", {
      value: params.resume.acknowledge,
      enumerable: false,
    });
  }
  return continuation.outcome;
}
