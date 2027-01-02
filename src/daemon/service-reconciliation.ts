import { isDeepStrictEqual } from "node:util";
import { formatCliCommand } from "../cli/command-format.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { GatewayServiceMutationRefusalError } from "../infra/gateway-supervision.js";
import { UPDATE_RUN_ID_ENV } from "../infra/update-control-plane-sentinel.js";
import { recordUpdateRunStep } from "../infra/update-run-ledger.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { auditGatewayServiceConfig, type GatewayServiceExpectedCommand } from "./service-audit.js";
import { captureGatewayServiceDefinitionBackup } from "./service-definition-backup.js";
import {
  gatewayServiceCommandMatchesRoot,
  resolveGatewayServiceInstallationRefreshRoot,
  resolveServiceEntrypoint,
} from "./service-layout.js";
import { withGatewayServiceOperationLock } from "./service-operation-lock.js";
import { settleGatewayServiceRebind } from "./service-rebind.js";
import type {
  GatewayServiceDefinitionBackupReceipt,
  GatewayServiceDefinitionTransactionHooks,
} from "./service-stage.js";
import type { GatewayServiceCommandConfig, GatewayServiceEnv } from "./service-types.js";
import {
  GatewayServiceAuthorityError,
  isUpdateOwnedGatewayServiceCommand,
  readGatewayServiceUpdateOriginalRoot,
  withGatewayServiceInstallationRecovery,
} from "./service-update-authority.js";
import { readGatewayServiceState, resolveGatewayService } from "./service.js";

export async function reconcileGatewayServiceDefinition(params: {
  env: GatewayServiceEnv;
  root: string | undefined;
  command: GatewayServiceCommandConfig | null;
  expectedCommand: GatewayServiceExpectedCommand;
  allowUnchangedReceipt?: boolean;
  install: (hooks: GatewayServiceDefinitionTransactionHooks) => Promise<void>;
  warn: (message: string) => void;
  keepOperatorEdits?: boolean;
}): Promise<GatewayServiceDefinitionBackupReceipt> {
  return await withGatewayServiceOperationLock(params.env, async (assertCurrent) => {
    let warningIndex = 0;
    const warn = (message: string) => {
      params.warn(message);
      const runId = process.env[UPDATE_RUN_ID_ENV];
      if (runId && !isUpdateOwnedGatewayServiceCommand()) {
        try {
          assertCurrent();
          recordUpdateRunStep(runId, {
            step: `warning:managed-service-reconciliation:${warningIndex++}`,
            status: "completed",
            endedAtMs: Date.now(),
            detail: message,
          });
        } catch {
          params.warn("Could not record the service definition warning in update history.");
        }
      }
    };
    const deny = (message: string): never => {
      warn(message);
      throw new Error(`SERVICE_DEFINITION_UNKNOWN: ${message}`);
    };
    const command = params.command;
    if (!command) {
      return deny("Gateway service definition could not be inspected; it was left unchanged.");
    }
    const inspectHint = `Run ${formatCliCommand("openclaw gateway status --deep", params.env)} before retrying after the active maintenance or update finishes.`;
    let keys: string[] = [];
    let preservePolicy: string[] = [];
    let execStartOnly = false;
    const transaction = await captureGatewayServiceDefinitionBackup({
      env: params.env,
      command,
      assertCurrent,
      allowUnchangedReceipt: params.allowUnchangedReceipt,
      inspect: async (definitionEnv) => {
        const current = await resolveGatewayService().readCommand(params.env, {
          requireEffective: true,
        });
        assertCurrent();
        if (!isDeepStrictEqual(current, command)) {
          throw new Error("Gateway service definition changed during inspection.");
        }
        const roots = [params.root, readGatewayServiceUpdateOriginalRoot()].filter(
          (root): root is string => Boolean(root),
        );
        const ownership = await Promise.all(
          roots.map((root) => gatewayServiceCommandMatchesRoot(root, command)),
        );
        assertCurrent();
        let matchesInstallation = ownership.includes(true);
        const entrypoint = resolveServiceEntrypoint(command);
        if (!matchesInstallation && params.root && entrypoint) {
          const { isRetiredPnpmGenerationOfInstall } =
            await import("../infra/update-global-pnpm-retired.js");
          matchesInstallation = await isRetiredPnpmGenerationOfInstall({
            entrypoint,
            activeRoot: params.root,
          });
          assertCurrent();
        }
        if (!matchesInstallation) {
          const state = await readGatewayServiceState(resolveGatewayService(), {
            env: params.env,
            requireEffective: true,
          });
          assertCurrent();
          if (!isDeepStrictEqual(state.command, command)) {
            throw new Error("Gateway service definition changed during inspection.");
          }
          const refreshRoot = await resolveGatewayServiceInstallationRefreshRoot({
            root: params.root,
            state,
          });
          assertCurrent();
          const owned =
            refreshRoot && (await gatewayServiceCommandMatchesRoot(refreshRoot, command));
          assertCurrent();
          if (!owned) {
            throw new Error("Gateway service belongs to an unknown or foreign installation.");
          }
        }
        const audit = await auditGatewayServiceConfig({
          env: definitionEnv,
          command,
          expectedCommand: params.expectedCommand,
        });
        assertCurrent();
        preservePolicy = [];
        for (const fact of audit.definitionDrift ?? []) {
          if (fact.kind === "preserved") {
            preservePolicy.push(fact.key);
            warn(fact.message);
          }
        }
        const edits =
          audit.definitionDrift?.filter(
            (fact) =>
              fact.kind === "unknown-edit" &&
              !(
                process.platform === "linux" &&
                command.sourcePath &&
                fact.sourcePath !== command.sourcePath &&
                fact.sourcePath &&
                command.definitionPaths?.includes(fact.sourcePath)
              ),
          ) ?? [];
        execStartOnly = Boolean(
          params.keepOperatorEdits && edits.length && !audit.definitionDriftError,
        );
        if (execStartOnly) {
          warn(
            `${edits.map((fact) => fact.message).join(" ")} Only ExecStart changes in this edited service definition; every other setting stays.`,
          );
          return;
        }
        if (audit.definitionDriftError || edits.length) {
          throw new Error(
            [audit.definitionDriftError, ...edits.map((fact) => `${fact.key}: ${fact.message}`)]
              .filter(Boolean)
              .join(" "),
          );
        }
        const preserveExecDelegation =
          isUpdateOwnedGatewayServiceCommand() ||
          isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS);
        keys =
          audit.definitionDrift
            ?.filter(
              (fact) =>
                fact.kind === "outdated" &&
                !(preserveExecDelegation && fact.key.startsWith("Service.Delegate")),
            )
            .map((fact) => fact.key) ?? [];
      },
    }).catch((error: unknown) => {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      if (error instanceof GatewayServiceAuthorityError) {
        warn(
          `Service definition refresh was skipped; the definition was left unchanged: ${String(error)}. ${inspectHint}`,
        );
        throw new GatewayServiceAuthorityError(error, error.outcome ?? "unchanged");
      }
      return deny(
        `Service definition inspection or backup failed; the definition was preserved: ${String(error)}`,
      );
    });
    return await settleGatewayServiceRebind(assertCurrent, async () => {
      let recoveryResult: boolean | undefined;
      let recoveryError: unknown;
      const backupDetails = () =>
        transaction.backupPaths.length
          ? ` Service definition backups retained at ${transaction.backupPaths.join(", ")}.`
          : "";
      try {
        return await withGatewayServiceInstallationRecovery(
          async () => {
            const taskPolicy = transaction.receipt.task?.afterPolicySha256;
            await params.install({
              ...transaction.hooks,
              preservePolicy,
              execStartOnly,
              preserveUnchangedFiles: process.platform === "darwin",
            });
            assertCurrent();
            const receipt = await transaction.finish();
            if (receipt.unchanged) {
              warn("Reactivated Gateway with the existing LaunchAgent definition.");
              return receipt;
            }
            const kept =
              taskPolicy !== undefined && receipt.task?.afterPolicySha256 === taskPolicy
                ? keys.filter((key) =>
                    /^(?:RegistrationInfo|Triggers|Principals|Settings|Actions)\./u.test(key),
                  )
                : [];
            const applied = keys.filter((key) => !kept.includes(key));
            const outcome = `${applied.length ? `Reconciled Gateway service definition: ${applied.join(", ")}.` : "Refreshed Gateway service definition."}${kept.length ? ` Scheduled Task settings were left unchanged: ${kept.join(", ")}. Run ${formatCliCommand("openclaw doctor --fix", params.env)} from a terminal opened with Run as administrator to apply them.` : ""}`;
            warn(`${outcome} Backup: ${transaction.backupPaths.join(", ")}`);
            return receipt;
          },
          async () => {
            try {
              recoveryResult = await transaction.compensate();
              return recoveryResult;
            } catch (error) {
              recoveryError = error;
              throw error;
            }
          },
        );
      } catch (error) {
        if (hasCommandProcessCleanupError(error)) {
          warn(`Service definition refresh did not settle.${backupDetails()}`);
          throw error;
        }
        if (error instanceof GatewayServiceAuthorityError) {
          warn(
            error.outcome === "unchanged" || error.outcome === "restored"
              ? `Service definition refresh stopped; the previous definition was ${error.outcome === "restored" ? "restored" : "left unchanged"}: ${String(error)}. ${inspectHint}`
              : `Service definition recovery could not be verified: ${String(error)}.${backupDetails()} ${inspectHint}`,
          );
          throw error;
        }
        if (recoveryResult === undefined) {
          warn(
            `Service definition refresh failed: ${String(error)}. Recovery could not be verified: ${String(recoveryError)}.${backupDetails()}`,
          );
          throw new GatewayServiceAuthorityError(
            new Error(
              `UPDATE_NATIVE_AUTHORITY: Service definition recovery is unverified: ${String(recoveryError)}`,
              { cause: error },
            ),
            "recovery-pending",
          );
        }
        const message = `Service definition refresh failed; the previous definition was ${recoveryResult ? "restored" : "left unchanged"}: ${String(error)}`;
        if (error instanceof GatewayServiceMutationRefusalError) {
          warn(message);
          throw error;
        }
        return deny(message);
      }
    });
  });
}
