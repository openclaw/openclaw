import { existsSync } from "node:fs";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  tryResolveAmbientOwnerAgentId,
} from "../../../agents/agent-scope.js";
import {
  type AuthProfileAuthorization,
  AuthProfileAuthorizationError,
} from "../../../agents/auth-profiles/authorization-contract.js";
import { captureAuthProfileAuthorization } from "../../../agents/auth-profiles/authorization.js";
import {
  isStoredCredentialCompatibleWithAuthProvider,
  resolveAuthProfileOrderWithMetadata,
} from "../../../agents/auth-profiles/order.js";
import { resolveAuthProfileDatabasePath } from "../../../agents/auth-profiles/sqlite.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../../../agents/auth-profiles/store-runtime.js";
import { resolveProviderModelAuthPolicy } from "../../../agents/model-auth-policy.js";
import {
  hasSyntheticLocalProviderAuthConfig,
  resolveProviderEntryApiKeyProfileReference,
} from "../../../agents/model-auth-provider-config.js";
import { resolveModelRuntimePolicy } from "../../../agents/model-runtime-policy.js";
import { isConfiguredKeyAuthSource } from "../../../agents/provider-model-auth-source-plan.js";
import { prepareAgentRuntimeAuth } from "../../../agents/runtime-plan/prepare-auth.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../../agents/session-runtime-compat.js";
import { quoteCliArg } from "../../../cli/quote-cli-arg.js";
import { resolveMergedModelProviderConfig } from "../../../config/model-provider-config.js";
import { resolveStateDir } from "../../../config/paths.js";
import { captureRuntimeConfig } from "../../../config/runtime-source-projection.js";
import { resolveSessionAuthProfileOverrideSource } from "../../../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import { prepareSqliteTargetFromSessionStorePath } from "../../../config/sessions/session-sqlite-target.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { tryResolveCronJobEffectiveAgentId } from "../../../cron/agent-id.js";
import {
  cronInferenceMigrationPayload,
  normalizeCronInferenceBinding,
  type CronInferenceBinding,
} from "../../../cron/inference-binding.js";
import {
  inspectCronInferenceAccount,
  prepareCronInferenceDiagnosticSession,
} from "../../../cron/inference-diagnostics.js";
import { resolveCronModelSelection } from "../../../cron/isolated-agent/model-selection.js";
import { normalizeCronJobCreate } from "../../../cron/normalize.js";
import { isInvalidCronSessionTargetIdError } from "../../../cron/session-target.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { prepareArtifactPreservingSqliteRead } from "../../../infra/sqlite-snapshot-source.js";
import type { PluginDoctorCronJob } from "../../../plugins/doctor-contract-module.js";
import { prepareProviderModelPolicySurfaces } from "../../../plugins/provider-model-routes.js";
import { resolveProviderAuthProfileId } from "../../../plugins/provider-runtime.js";
import { isArtifactPreservingStateRead } from "../../../state/artifact-preserving-state-reads.js";
import { getOpenClawDatabaseMaintenanceScope } from "../../../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { readAppliedUpgradeShadowRoots } from "../../../state/state-upgrade-receipts.js";
import { isUserModelAuthProfileId } from "../../../state/user-model-account-id.js";
import { canonicalLegacyAuthProvider } from "../auth-alias-transforms.js";
import {
  cronBindingRenameProofKey,
  type CronBindingRenameProofs,
} from "./inference-binding-rename.js";
import { inspectCronJobsForDoctor, repairCronInferenceBindingsForDoctor } from "./store-repair.js";

/** Name the provider a retired alias moved to, so recovery advice never points at a dead route. */
function canonicalAdviceModelRef(modelRef: string, cfg: OpenClawConfig): string {
  const separator = modelRef.indexOf("/");
  const provider = modelRef.slice(0, Math.max(separator, 0)).trim().toLowerCase();
  // A configured provider under a retired alias name is a live custom route, not the alias.
  const configured = Object.keys(cfg.models?.providers ?? {}).some(
    (key) => key.trim().toLowerCase() === provider,
  );
  return separator > 0 && !configured
    ? `${canonicalLegacyAuthProvider(provider)}${modelRef.slice(separator)}`
    : modelRef;
}

/** Adopt a current, unambiguous account once; never reinterpret run telemetry as authority. */
export async function maybeRepairCronInferenceBindings(params: {
  cfg: OpenClawConfig;
  shouldRepair: boolean;
  env?: NodeJS.ProcessEnv;
  /**
   * Doctor's committed auth-profile renames (for example, `google-gemini-cli:x` to `google:x`) and the bindings proven
   * current for the old account just before that rename. Only proven bindings follow it.
   */
  authProfileRename?: {
    profileIdMap: ReadonlyMap<string, string>;
    proofs: CronBindingRenameProofs;
  };
}): Promise<{ changes: string[]; warnings: string[] }> {
  const env = params.env ?? process.env;
  const warnings: string[] = [];
  const retained: AuthProfileAuthorization[] = [];
  const changes: Array<{
    job: PluginDoctorCronJob;
    binding: CronInferenceBinding;
    previousBinding?: CronInferenceBinding;
  }> = [];
  const descriptions: string[] = [];
  const capturedConfigs = new Map<OpenClawConfig, OpenClawConfig>();
  const inspectedAgents = new Set<string>();
  const renamedProfileFor = (job: PluginDoctorCronJob, binding: unknown): string | undefined => {
    const proof = params.authProfileRename?.proofs.get(cronBindingRenameProofKey(job));
    return isRecord(binding) &&
      proof &&
      binding.profileId === proof.profileId &&
      binding.authorizationId === proof.authorizationId
      ? params.authProfileRename?.profileIdMap.get(proof.profileId)
      : undefined;
  };
  const captureConfig = (config: OpenClawConfig): OpenClawConfig => {
    let captured = capturedConfigs.get(config);
    if (!captured) {
      captured = captureRuntimeConfig(config);
      capturedConfigs.set(config, captured);
    }
    return captured;
  };
  try {
    const maintenance = getOpenClawDatabaseMaintenanceScope();
    if (params.shouldRepair && !maintenance?.ownsSchemaMaintenance) {
      throw new Error("Inference account migration requires offline Doctor maintenance.");
    }
    const inventory = await inspectCronJobsForDoctor({ env });
    await prepareProviderModelPolicySurfaces();
    let shadowRoots: string[] | undefined;
    for (const stored of inventory.jobs) {
      const definition = stored.definition;
      if (
        !definition ||
        stored.invalidReason ||
        (definition.inferenceBinding !== undefined &&
          !params.shouldRepair &&
          !renamedProfileFor(stored, definition.inferenceBinding)) ||
        definition.runtimeAuthority !== undefined ||
        definition.runtimeAuthorityRecoveryRequired
      ) {
        continue;
      }
      let verifyingSavedAccount = false;
      let modelRef: string | undefined;
      let isSystemEvent = false;
      let listAccountsCommand = "openclaw models auth list";
      const label = `${normalizeOptionalString(definition.name) ?? stored.id} (${stored.id})`;
      const accountEditAdvice = () => {
        const modelArg = quoteCliArg(
          `${modelRef ? canonicalAdviceModelRef(modelRef, params.cfg) : "<provider/model>"}@<profileId>`,
        );
        return isSystemEvent
          ? `To bind a stored account for the main session’s model without changing the reminder, run openclaw automations edit ${quoteCliArg(stored.id)} --model ${modelArg}.`
          : `To choose the account, run openclaw automations edit ${quoteCliArg(stored.id)} --model ${modelArg}.`;
      };
      try {
        // Malformed legacy rows must not abandon adoption for unrelated jobs or partitions.
        // Normalize only resolver input; the committed definition retains every authored field.
        const job = normalizeCronJobCreate(definition);
        const payload = job && cronInferenceMigrationPayload(job);
        if (!job || !payload) {
          continue;
        }
        const previous = normalizeCronInferenceBinding(definition.inferenceBinding);
        if (previous && isUserModelAuthProfileId(previous.profileId)) {
          continue;
        }
        isSystemEvent = payload.kind === "systemEvent";
        modelRef = payload.kind === "agentTurn" ? payload.model : undefined;
        const agentId = tryResolveCronJobEffectiveAgentId(
          job,
          tryResolveAmbientOwnerAgentId(params.cfg),
        );
        if (!agentId || !resolveAgentConfig(params.cfg, agentId)) {
          throw new Error("Select the job's execution agent before adopting an inference account.");
        }
        listAccountsCommand += ` --agent ${quoteCliArg(agentId)}`;
        // Resolve legacy ownership before capturing; matching provider loads share this generation.
        // Account selection and authorization still use each job's own agent and session.
        const config = captureConfig(params.cfg);
        // The inspection owner retains one image for sessions, auth and catalogs across jobs.
        if (isArtifactPreservingStateRead("agent") && !inspectedAgents.has(agentId)) {
          const sessionTarget = await prepareSqliteTargetFromSessionStorePath(
            resolveSessionStorePathCore(config.session?.store, { agentId, env }),
            { agentId, env },
          );
          for (const agentPath of new Set([
            resolveAuthProfileDatabasePath(resolveAgentDir(config, agentId, env)),
            sessionTarget.path,
          ])) {
            if (existsSync(agentPath)) {
              await prepareArtifactPreservingSqliteRead(agentPath);
            }
          }
          inspectedAgents.add(agentId);
        }
        const session = await prepareCronInferenceDiagnosticSession({
          cfg: config,
          agentId,
          job: { ...job, id: stored.id },
        });
        if (session.initialSessionEntry?.modelSelectionLocked === true) {
          warnings.push(
            `Automation ${label}: its session is owned by a native runtime; no host inference account was adopted. Recover ownership through that runtime before changing this job.`,
          );
          continue;
        }
        const selected = await resolveCronModelSelection({
          cfg: config,
          agentId,
          agentDir: resolveAgentDir(config, agentId),
          workspaceDir: resolveAgentWorkspaceDir(config, agentId),
          agentConfigOverride: resolveAgentConfig(config, agentId),
          sessionEntry: session.sessionEntry,
          payloadKind: payload.kind,
          payloadModel: modelRef,
          isGmailHook: payload.kind === "agentTurn" && payload.externalContentSource === "gmail",
        });
        if (!selected.ok) {
          throw new Error(selected.error);
        }
        modelRef = `${selected.provider}/${selected.model}`;
        const cfg = captureConfig(selected.owner.config);
        const renamedProfileId = renamedProfileFor(stored, previous);
        if (previous && renamedProfileId && renamedProfileId !== previous.profileId) {
          // Doctor renamed this account (receipt-recorded, like session pins and model refs) after
          // proving this exact binding current for it; the binding follows instead of dead-ending.
          const provider = canonicalLegacyAuthProvider(previous.provider);
          const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(
            selected.owner.agentDir,
          );
          const credential = store.profiles[renamedProfileId];
          if (!credential || credential.provider !== provider) {
            throw new Error(
              `The renamed account ${renamedProfileId} is not a stored ${provider} account.`,
            );
          }
          const { authRequirement } = resolveProviderModelAuthPolicy({
            provider,
            mode: credential.type,
            authFlow: credential.type === "oauth" ? credential.authFlow : undefined,
          });
          if (authRequirement !== previous.authRequirement) {
            throw new Error(
              `The renamed account ${renamedProfileId} no longer provides ${previous.authRequirement} inference.`,
            );
          }
          const description = `Automation ${label}: follow the renamed ${previous.profileId} account as ${renamedProfileId}; schedule and run history unchanged.`;
          if (!params.shouldRepair) {
            // The proof exists only in the run that renamed the account; a later --fix cannot
            // rebuild it once the old account is gone, so advise the explicit edit instead.
            const modelArg = quoteCliArg(
              `${canonicalAdviceModelRef(modelRef, params.cfg)}@${renamedProfileId}`,
            );
            warnings.push(
              `Automation ${label}: its ${previous.profileId} account was renamed to ${renamedProfileId} without repair, so its recorded account was not moved. To keep it on that account, run openclaw automations edit ${quoteCliArg(stored.id)} --model ${modelArg}.`,
            );
            continue;
          }
          const authority = await captureAuthProfileAuthorization({
            cfg,
            agentDir: selected.owner.agentDir,
            profileId: renamedProfileId,
            // The credential owner captures and revalidates the Doctor maintenance scope.
            assertCurrent() {},
          });
          retained.push(authority);
          authority.assertCurrent();
          changes.push({
            job: stored,
            binding: {
              ...previous,
              provider,
              profileId: renamedProfileId,
              authorizationId: authority.authorizationId,
            },
            previousBinding: previous,
          });
          descriptions.push(description);
          continue;
        }
        if (previous) {
          shadowRoots ??= readAppliedUpgradeShadowRoots(resolveStateDir(env));
          // With no receipt, the owner can confirm the current binding but cannot repair a mismatch.
          verifyingSavedAccount = true;
          const authority = await captureAuthProfileAuthorization({
            cfg,
            agentDir: selected.owner.agentDir,
            profileId: previous.profileId,
            upgradeRecovery: { recordedId: previous.authorizationId, shadowRoots },
            assertCurrent() {},
          });
          if (authority.authorizationId === previous.authorizationId) {
            authority.dispose();
            continue;
          }
          retained.push(authority);
          changes.push({
            job: stored,
            binding: { ...previous, authorizationId: authority.authorizationId },
            previousBinding: previous,
          });
          descriptions.push(
            `Automation ${label}: restored its existing ${previous.profileId} account after the state upgrade; schedule and run history unchanged.`,
          );
          continue;
        }
        const account = await inspectCronInferenceAccount({
          cfg: selected.cfgWithAgentDefaults,
          agentId,
          agentDir: selected.owner.agentDir,
          job: { id: stored.id, name: job.name, payload },
          provider: selected.provider,
          model: selected.model,
          configuredProfileId: selected.configuredProfileId,
          session,
        });
        if (account.cliExecution) {
          if (account.warning) {
            warnings.push(account.warning);
          }
          continue;
        }
        const runtime =
          resolveSessionRuntimeOverrideForProvider({
            cfg,
            provider: selected.provider,
            entry: session.sessionEntry,
          }) ??
          resolveModelRuntimePolicy({
            config: cfg,
            agentId,
            provider: selected.provider,
            modelId: selected.model,
          }).policy?.id;
        if (runtime && runtime !== "openclaw" && runtime !== "auto" && runtime !== "codex") {
          warnings.push(
            `Automation ${label}: runtime ${runtime} inference ownership was left unchanged; no host account was adopted. Use that runtime's account/recovery flow if this job needs adoption.`,
          );
          continue;
        }
        // Codex also runs with host-managed accounts. Its core auth planner owns that
        // choice; selecting the runtime alone does not establish native login ownership.
        const runtimeAuth =
          runtime === "codex"
            ? {
                harnessId: runtime,
                harnessRuntime: runtime,
                harnessAuthBootstrap: "harness" as const,
              }
            : {};
        const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(
          selected.owner.agentDir,
        );
        const sessionPin = resolveSessionAuthProfileOverrideSource(session.sessionEntry);
        const sessionProfileId = session.sessionEntry.authProfileOverride;
        const sessionCredential = sessionProfileId ? store.profiles[sessionProfileId] : undefined;
        const compatibleSessionPin =
          !sessionCredential ||
          isStoredCredentialCompatibleWithAuthProvider({
            cfg,
            provider: selected.provider,
            credential: sessionCredential,
          });
        let explicitProfileId =
          (payload.kind === "systemEvent" && account.preference?.source === "user"
            ? account.preference.profileId
            : selected.configuredProfileId) ??
          ((sessionPin === "user" || sessionPin === "user-link") && compatibleSessionPin
            ? sessionProfileId
            : undefined);
        const explicitUserSelection = Boolean(explicitProfileId);
        const currentAuth = prepareAgentRuntimeAuth({
          ...runtimeAuth,
          config: cfg,
          provider: selected.provider,
          modelId: selected.model,
          agentId,
          agentDir: selected.owner.agentDir,
          workspaceDir: selected.owner.workspaceDir,
          // A rate-limit cooldown only defers the usual account; recording around it would make
          // a temporary fallback permanent. Disabled and blocked accounts stay excluded.
          authProfileStore: {
            ...store,
            usageStats: Object.fromEntries(
              Object.entries(store.usageStats ?? {}).map(
                ([
                  profileId,
                  {
                    cooldownUntil: _until,
                    cooldownReason: _reason,
                    cooldownModel: _model,
                    modelCooldowns: _modelCooldowns,
                    ...stats
                  },
                ]) => [profileId, stats],
              ),
            ),
          },
          sessionAuthProfileId: explicitProfileId,
          sessionAuthProfileSource: explicitProfileId ? "user" : undefined,
          ...(explicitProfileId
            ? { requiredAuthProfileId: explicitProfileId, allowAuthProfileFallback: false }
            : {}),
          // Same hook as a run, so the first attempt is the account an unbound run used.
          resolveProviderPreferredProfileId: (context) =>
            resolveProviderAuthProfileId({
              provider: selected.provider,
              config: cfg,
              workspaceDir: selected.owner.workspaceDir,
              env,
              context,
            }),
        });
        // Synthetic, env and provider-config routes have no stored account to record; the
        // runtime keeps such a job on that key and refuses it once a stored account is eligible.
        const firstSource = currentAuth.attempts[0]?.plan.credentialSource;
        if (isConfiguredKeyAuthSource(firstSource)) {
          continue;
        }
        if (firstSource?.kind === "direct") {
          throw new Error(
            "The current route uses an ambient credential, not a durable stored account.",
          );
        }
        if (runtime === "codex" && firstSource?.kind !== "profile") {
          // Native/credentialless auth has no host account for Doctor to adopt.
          continue;
        }
        if (!explicitProfileId) {
          const providerPin = resolveProviderEntryApiKeyProfileReference({
            cfg,
            provider: selected.provider,
            store,
          });
          const firstAttempt = currentAuth.attempts[0];
          if (
            providerPin.kind === "profile" &&
            firstAttempt?.kind === "profile" &&
            firstAttempt.profileId === providerPin.profileId
          ) {
            explicitProfileId = providerPin.profileId;
          }
        }
        const order = explicitProfileId
          ? [explicitProfileId]
          : resolveAuthProfileOrderWithMetadata({
              cfg,
              store,
              provider: currentAuth.plan.harnessAuthProvider ?? selected.provider,
              forModel: selected.model,
              readinessMode: "read-only",
              includePendingOAuthRefresh: true,
            }).profileIds;
        const candidates: Array<{
          profileId: string;
          authRequirement: CronInferenceBinding["authRequirement"];
        }> = [];
        for (const profileId of order) {
          try {
            const prepared = prepareAgentRuntimeAuth({
              ...runtimeAuth,
              config: cfg,
              provider: selected.provider,
              modelId: selected.model,
              agentId,
              agentDir: selected.owner.agentDir,
              workspaceDir: selected.owner.workspaceDir,
              authProfileStore: store,
              requiredAuthProfileId: profileId,
              allowAuthProfileFallback: false,
            });
            const [attempt] = prepared.attempts;
            const credential = store.profiles[profileId];
            const authRequirement =
              attempt?.plan.modelRoute?.authRequirement ??
              (credential &&
                resolveProviderModelAuthPolicy({
                  provider: selected.provider,
                  mode: credential.type,
                  authFlow: credential.type === "oauth" ? credential.authFlow : undefined,
                }).authRequirement);
            if (attempt?.kind === "profile" && attempt.profileId === profileId && authRequirement) {
              candidates.push({ profileId, authRequirement });
            }
          } catch (error) {
            if (explicitProfileId) {
              throw error;
            }
          }
        }
        if (candidates.length === 0 && !explicitProfileId) {
          const prepared = prepareAgentRuntimeAuth({
            ...runtimeAuth,
            config: cfg,
            provider: selected.provider,
            modelId: selected.model,
            agentId,
            agentDir: selected.owner.agentDir,
            authProfileStore: store,
          });
          if (
            prepared.attempts.every(
              ({ plan }) =>
                plan.credentialSource?.kind === "direct" &&
                plan.credentialSource.evidence === "synthetic",
            ) ||
            hasSyntheticLocalProviderAuthConfig({
              cfg,
              provider: selected.provider,
              route: resolveMergedModelProviderConfig(cfg, selected.provider),
            })
          ) {
            continue;
          }
        }
        // Several eligible accounts: record the one a run would take now. With auth.order that is the
        // account every earlier run used; without it, runs rotated by last use. The log names the others.
        const plannedProfileId =
          currentAuth.attempts[0]?.kind === "profile"
            ? currentAuth.attempts[0].profileId
            : undefined;
        const candidate =
          candidates.length === 1
            ? candidates[0]
            : explicitProfileId
              ? undefined
              : candidates.find((c) => c.profileId === plannedProfileId);
        if (!candidate) {
          throw new Error(
            candidates.length > 1
              ? `More than one inference account is eligible: ${candidates.map((c) => c.profileId).join(", ")}.`
              : "No available stored inference account can be retained.",
          );
        }
        const alternatives = candidates
          .filter((c) => c.profileId !== candidate.profileId)
          .map((c) => c.profileId);
        if (isUserModelAuthProfileId(candidate.profileId)) {
          throw new Error(
            "A personal inference account requires explicit adoption by its authorized owner.",
          );
        }
        const description = `Automation ${label}: retain ${candidate.profileId} for ${modelRef}; model/default/fallback selections stay unchanged.${alternatives.length > 0 ? ` Also eligible: ${alternatives.join(", ")}. ${accountEditAdvice()}` : ""}`;
        if (!params.shouldRepair) {
          warnings.push(
            `${description} Its runs are refused until it records this account. Run openclaw doctor --fix to record it.`,
          );
          continue;
        }
        const authority = await captureAuthProfileAuthorization({
          profileId: candidate.profileId,
          agentDir: selected.owner.agentDir,
          cfg,
          // The credential owner captures and revalidates the Doctor maintenance scope.
          assertCurrent() {},
        });
        retained.push(authority);
        authority.assertCurrent();
        changes.push({
          job: stored,
          binding: {
            version: 1,
            provider: selected.provider,
            profileId: candidate.profileId,
            authorizationId: authority.authorizationId,
            authRequirement: candidate.authRequirement,
            ...(runtime === "codex" ? { runtime } : {}),
            source: explicitUserSelection
              ? "user"
              : (currentAuth.plan.forwardedAuthProfileSource ?? "auto"),
          },
        });
        descriptions.push(description);
      } catch (error) {
        const recovery = isInvalidCronSessionTargetIdError(error)
          ? `Repair its session target with openclaw automations edit ${quoteCliArg(stored.id)} --session <target>, then retry Doctor.`
          : `Inspect available accounts with ${listAccountsCommand}. ${accountEditAdvice()}`;
        const reason =
          verifyingSavedAccount &&
          error instanceof AuthProfileAuthorizationError &&
          error.code === "MCP_AUTHORIZATION_RETIRED"
            ? "The saved account no longer matches and no usable upgrade receipt proves it is the same account. The job was left unchanged."
            : formatErrorMessage(error);
        warnings.push(
          `Automation ${label}: inference account was not migrated: ${reason} ${recovery}`,
        );
      }
    }
    if (changes.length === 0) {
      return { changes: [], warnings };
    }
    if (!maintenance?.ownsSchemaMaintenance) {
      throw new Error("Inference account migration requires offline Doctor maintenance.");
    }
    const assertCurrent = () => {
      maintenance.assertDatabaseAccess(resolveOpenClawStateSqlitePath(env));
      for (const authority of retained) {
        authority.assertCurrent();
      }
    };
    const result = await repairCronInferenceBindingsForDoctor(
      { env },
      { assertCurrent, assertOwnedInTransaction: assertCurrent },
      inventory,
      changes,
    );
    return {
      changes: [
        ...descriptions,
        ...(result.backupPath ? [`Saved pre-repair cron backup: ${result.backupPath}`] : []),
      ],
      warnings: [...warnings, ...(result.warnings ?? [])],
    };
  } catch (error) {
    return {
      changes: [],
      warnings: [
        ...warnings,
        `Cron inference account migration was not committed: ${formatErrorMessage(error)}`,
      ],
    };
  } finally {
    for (const authority of retained) {
      authority.dispose();
    }
  }
}
