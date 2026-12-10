import { listAgentIds, resolveAgentDir } from "../agents/agent-scope.js";
import {
  buildCommandAuthHealthSummary,
  describeOAuthExpiry,
  formatRemainingShort,
  type AuthHealthSummary,
} from "../agents/auth-health.js";
import {
  ensureAuthProfileStoreAsync,
  type AuthProfileStore,
  findPersistedAuthProfileCredentialAsync,
  hasAnyAuthProfileStoreSourceAsync,
  hasLocalAuthProfileStoreSourceAsync,
  loadAuthProfileStoreForRuntimeAsync,
  resolveApiKeyForProfile,
} from "../agents/auth-profiles.js";
import { DEFAULT_OAUTH_REFRESH_MARGIN_MS } from "../agents/auth-profiles/credential-state.js";
import { formatAuthDoctorHint } from "../agents/auth-profiles/doctor.js";
import {
  buildAuthProfileUnusableHint,
  buildOAuthRefreshFailureLoginCommand,
  classifyOAuthRefreshFailure,
  type OAuthRefreshFailureReason,
} from "../agents/auth-profiles/oauth-refresh-failure.js";
import { shouldUseMainOwnerForLocalOAuthCredential } from "../agents/auth-profiles/ownership.js";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { resolveSharedAuthStorePath } from "../agents/auth-profiles/path-resolve.js";
import { resolveAuthStorePathForDisplay } from "../agents/auth-profiles/paths.js";
import { withAuthProfileReaderCleanup } from "../agents/auth-profiles/reader-cleanup.js";
import { prepareAgentAuthProfileRowsRead } from "../agents/auth-profiles/sqlite-read.js";
import { resolveAuthProfileDatabasePath } from "../agents/auth-profiles/sqlite.js";
import { buildProviderAuthRecoveryHint } from "../agents/provider-auth-recovery-hint.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatInlineCodeSpan } from "../shared/markdown-code.js";
import { readConfigMachineStateAsync } from "../state/config-machine-state-async.js";
import { updateConfigMachineState } from "../state/config-machine-state-write.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { isRecord } from "../utils.js";
import { decideDoctorPendingFromLiveStores } from "./doctor-live-store-pending.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import { listUnavailableAuthProfiles } from "./models/auth-unavailability.js";

const OPENAI_PROVIDER_ID = "openai";
const LEGACY_CODEX_PROVIDER_ID = "openai-codex";
const OPENAI_BASE_URL = "https://api.openai.com/v1";
const LEGACY_CODEX_APIS = new Set(["openai-responses", "openai-completions"]);
const AUTH_PROFILES_CHECK_ID = "core/doctor/auth-profiles";
const COPILOT_NOTICE_KEY = "doctor.githubCopilotAmbientTokenNotice";
const DOCTOR_REAUTH_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  [LEGACY_CODEX_PROVIDER_ID]: OPENAI_PROVIDER_ID,
};

/** Whether the retired ambient-token notice is still unclaimed for this state directory. */
async function isCopilotAmbientTokenNoticePending(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (
    !(env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim()) ||
    env.COPILOT_GITHUB_TOKEN?.trim() ||
    cfg.models?.providers?.["github-copilot"] ||
    Object.values(cfg.auth?.profiles ?? {}).some(
      (profile) => profile.provider === "github-copilot",
    ) ||
    (await readConfigMachineStateAsync<boolean>(COPILOT_NOTICE_KEY, { env }))
  ) {
    return false;
  }
  const agentDirs = [undefined, ...listAgentIds(cfg).map((id) => resolveAgentDir(cfg, id, env))];
  for (const agentDir of agentDirs) {
    const store = await loadAuthProfileStoreForRuntimeAsync(
      agentDir,
      { readOnly: true, allowKeychainPrompt: false },
      env,
    );
    if (Object.values(store.profiles).some((profile) => profile.provider === "github-copilot")) {
      return false;
    }
  }
  return true;
}

/** Explain the retired ambient-token activation once per state directory. */
export async function collectCopilotAmbientTokenFindings(
  cfg: OpenClawConfig,
  env = process.env,
): Promise<readonly HealthFinding[]> {
  if (!(await isCopilotAmbientTokenNoticePending(cfg, env))) {
    return [];
  }
  let claimed = false;
  updateConfigMachineState<boolean>(
    COPILOT_NOTICE_KEY,
    (shown) => {
      claimed = shown !== true;
      return true;
    },
    { env },
  );
  if (claimed) {
    return [
      {
        checkId: "core/doctor/copilot-ambient-token",
        severity: "info",
        category: "recommended",
        message: "GitHub Copilot is no longer enabled by GH_TOKEN/GITHUB_TOKEN.",
        fixHint:
          "To use Copilot, run openclaw models auth login --provider github-copilot or set COPILOT_GITHUB_TOKEN. No action needed if you do not use Copilot.",
        docsUrl: "https://docs.openclaw.ai/providers/github-copilot",
      },
    ];
  }
  return [];
}

/** Surface the one-time relocation while the legacy shared owner is still active. */
export async function collectSharedAuthStoreFindings(
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly HealthFinding[]> {
  if ((await prepareSharedAuthStoreOwnership(env)).location !== "legacy-main") {
    return [];
  }
  const databasePath = resolveSharedAuthStorePath(env);
  const source = await prepareAgentAuthProfileRowsRead({
    databasePath,
    env,
  });
  const readable = await withAuthProfileReaderCleanup(
    async () => {
      const rows = await source.read();
      source.assertCurrent();
      return rows.store.status === "readable";
    },
    [source],
    { read: "Shared auth source read failed", cleanup: "Shared auth source cleanup failed" },
  );
  if (!readable) {
    return [];
  }
  return [
    {
      checkId: "core/doctor/shared-auth-store",
      severity: "warning",
      category: "recommended",
      message: "Shared auth profiles still live in the main agent database.",
      fixHint:
        "Run openclaw doctor --fix to move them into shared SQLite state and make the main agent deletable.",
      docsUrl: "https://docs.openclaw.ai/concepts/oauth",
    },
  ];
}

function hasConfiguredCodexOAuthProfile(cfg: OpenClawConfig): boolean {
  return Object.values(cfg.auth?.profiles ?? {}).some(
    (profile) =>
      (profile.provider === OPENAI_PROVIDER_ID || profile.provider === LEGACY_CODEX_PROVIDER_ID) &&
      profile.mode === "oauth",
  );
}

async function hasStoredCodexOAuthProfile(): Promise<boolean> {
  const store = await ensureAuthProfileStoreAsync(undefined, {
    allowKeychainPrompt: false,
    readOnly: true,
  });
  return Object.values(store.profiles).some(
    (profile) =>
      (profile.provider === OPENAI_PROVIDER_ID || profile.provider === LEGACY_CODEX_PROVIDER_ID) &&
      profile.type === "oauth",
  );
}

function normalizeCodexOverrideBaseUrl(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string") {
    return undefined;
  }
  return baseUrl.trim().replace(/\/+$/, "");
}

function isLegacyCodexTransportShape(value: unknown, inheritedBaseUrl?: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const api = typeof value.api === "string" ? value.api : undefined;
  if (!api || !LEGACY_CODEX_APIS.has(api)) {
    return false;
  }
  const baseUrl = normalizeCodexOverrideBaseUrl(value.baseUrl ?? inheritedBaseUrl);
  return !baseUrl || baseUrl === OPENAI_BASE_URL;
}

function hasLegacyCodexTransportOverride(providerOverride: unknown): boolean {
  if (!isRecord(providerOverride)) {
    return false;
  }
  if (isLegacyCodexTransportShape(providerOverride)) {
    return true;
  }
  const models = providerOverride.models;
  if (!Array.isArray(models)) {
    return false;
  }
  return models.some((model) => isLegacyCodexTransportShape(model, providerOverride.baseUrl));
}

function buildCodexProviderOverrideWarning(providerOverride: unknown): string {
  const lines = [
    `- models.providers.${LEGACY_CODEX_PROVIDER_ID} contains a legacy transport override while Codex OAuth is configured.`,
    "- Older OpenAI transport settings can shadow the built-in Codex OAuth provider path.",
  ];
  if (isRecord(providerOverride)) {
    const record = providerOverride;
    if (typeof record.api === "string") {
      lines.push(`- models.providers.${LEGACY_CODEX_PROVIDER_ID}.api=${record.api}`);
    }
    if (typeof record.baseUrl === "string") {
      lines.push(`- models.providers.${LEGACY_CODEX_PROVIDER_ID}.baseUrl=${record.baseUrl}`);
    }
  }
  lines.push(
    `- Remove or rewrite the legacy transport override to restore the built-in Codex OAuth provider path after recent fixes.`,
  );
  lines.push(
    "- Custom proxies and header-only overrides can stay; this warning only targets old OpenAI transport settings.",
  );
  return lines.join("\n");
}

export async function collectLegacyCodexProviderOverrideFindings(
  cfg: OpenClawConfig,
): Promise<readonly HealthFinding[]> {
  const providerOverride = cfg.models?.providers?.[LEGACY_CODEX_PROVIDER_ID];
  if (!providerOverride) {
    return [];
  }
  if (!hasLegacyCodexTransportOverride(providerOverride)) {
    return [];
  }
  if (!hasConfiguredCodexOAuthProfile(cfg) && !(await hasStoredCodexOAuthProfile())) {
    return [];
  }
  return [
    {
      checkId: AUTH_PROFILES_CHECK_ID,
      severity: "warning",
      category: "fix-now",
      message:
        "Legacy openai-codex transport override can shadow configured Codex OAuth credentials.",
      path: `models.providers.${LEGACY_CODEX_PROVIDER_ID}`,
      target: LEGACY_CODEX_PROVIDER_ID,
      fixHint: buildCodexProviderOverrideWarning(providerOverride),
      docsUrl: "https://docs.openclaw.ai/providers/openai",
    },
  ];
}

type AuthIssue = AuthHealthSummary["profiles"][number];

type AuthProfileHealthTarget = {
  label: string;
  agentId?: string;
  agentDir?: string;
};

async function listAuthProfileHealthTargets(
  cfg: OpenClawConfig,
): Promise<AuthProfileHealthTarget[]> {
  await prepareSharedAuthStoreOwnership();
  const targets = new Map<string, AuthProfileHealthTarget>();
  if (
    (await hasAnyAuthProfileStoreSourceAsync()) ||
    Object.keys(cfg.auth?.profiles ?? {}).length > 0
  ) {
    targets.set(resolveSharedAuthStorePath(), { label: "Shared" });
  }
  for (const agentId of listAgentIds(cfg)) {
    const agentDir = resolveAgentDir(cfg, agentId);
    const databasePath = resolveAuthProfileDatabasePath(agentDir);
    if (!targets.has(databasePath) && (await hasLocalAuthProfileStoreSourceAsync(agentDir))) {
      targets.set(databasePath, { label: `Agent ${agentId}`, agentId, agentDir });
    }
  }

  return [...targets.values()];
}

function formatOAuthRefreshFailureReason(reason: OAuthRefreshFailureReason | null): string {
  switch (reason) {
    case "refresh_token_reused":
    case "expired":
    case "invalid_grant":
    case "revoked":
      return reason;
    case "sign_in_again":
      return "sign in again";
    case "invalid_refresh_token":
      return "invalid refresh token";
    default:
      return "refresh failed";
  }
}

async function resolveAuthIssueHint(
  issue: AuthIssue,
  cfg: OpenClawConfig,
  store: AuthProfileStore,
): Promise<string> {
  if (issue.reasonCode === "invalid_expires") {
    return "Invalid token expires metadata. Set a future Unix ms timestamp or remove expires.";
  }
  if (issue.reasonCode === "malformed_api_key") {
    return "Paste the API key value, not an OpenClaw onboarding command.";
  }
  const providerHint = await formatAuthDoctorHint({
    cfg,
    store,
    provider: issue.provider,
    profileId: issue.profileId,
  });
  if (providerHint.trim()) {
    return providerHint;
  }
  return buildProviderAuthRecoveryHint({
    provider: issue.provider,
  }).replace(/^Run /, "Re-auth via ");
}

async function collectAuthProfileCooldowns(store: AuthProfileStore) {
  return Promise.all(
    listUnavailableAuthProfiles(store).map(
      async ({ profileId, provider, kind, reason, classification, remainingMs }) => {
        const displayReason = classification ?? reason;
        return {
          profileId,
          kind: `${kind}${displayReason ? `:${displayReason}` : ""}`,
          remaining: formatRemainingShort(remainingMs),
          hint: buildAuthProfileUnusableHint({
            kind,
            reason,
            // Local cooldowns can refer to shared credentials, whose expiry is checked separately.
            provider:
              provider ??
              (await findPersistedAuthProfileCredentialAsync({ profileId }))?.provider ??
              profileId,
            profileId,
          }),
        };
      },
    ),
  );
}

function isAuthProfileHealthIssue(profile: AuthHealthSummary["profiles"][number]): boolean {
  if (profile.type === "api_key") {
    return profile.status === "missing";
  }
  return (
    (profile.type === "oauth" || profile.type === "token") &&
    (profile.status === "expired" || profile.status === "expiring" || profile.status === "missing")
  );
}

async function loadAuthProfileHealth(params: {
  cfg: OpenClawConfig;
  target: AuthProfileHealthTarget;
  allowKeychainPrompt: boolean;
  readOnly?: boolean;
}) {
  // Same-store inheritance keeps local cooldowns and CLI overlays. Credential health follows
  // canonical OAuth ownership, so stale local copies cannot refresh shared credentials twice.
  const store = await loadAuthProfileStoreForRuntimeAsync(params.target.agentDir, {
    inheritedAuthDir: params.target.agentDir,
    allowKeychainPrompt: params.allowKeychainPrompt,
    readOnly: params.readOnly,
  });
  const profiles: AuthProfileStore["profiles"] = {};
  for (const [profileId, local] of Object.entries(store.profiles)) {
    if (
      params.target.agentDir &&
      local.type === "oauth" &&
      shouldUseMainOwnerForLocalOAuthCredential({
        profileId,
        local,
        main: await findPersistedAuthProfileCredentialAsync({ profileId }),
      })
    ) {
      continue;
    }
    profiles[profileId] = local;
  }
  return {
    store,
    summary: await buildCommandAuthHealthSummary({
      store: { ...store, profiles },
      cfg: params.cfg,
    }),
  };
}

async function collectAuthProfileTargetFindings(params: {
  cfg: OpenClawConfig;
  target: AuthProfileHealthTarget;
  labelStores: boolean;
  store: AuthProfileStore;
  summary: AuthHealthSummary;
}): Promise<HealthFinding[]> {
  const findings: HealthFinding[] = [];
  const owner = params.labelStores ? `${params.target.label} auth profile` : "Auth profile";
  const path = resolveAuthStorePathForDisplay(params.target.agentDir);
  const orderedProfiles = new Map(
    Object.entries(params.store.order ?? {}).flatMap(([provider, profileIds]) =>
      profileIds.map((profileId) => [profileId, provider] as const),
    ),
  );
  for (const [profileId, provider] of orderedProfiles) {
    if (
      params.store.profiles[profileId] ||
      (await findPersistedAuthProfileCredentialAsync({
        agentDir: params.target.agentDir,
        profileId,
      }))
    ) {
      continue;
    }
    findings.push({
      checkId: AUTH_PROFILES_CHECK_ID,
      severity: "warning",
      category: "fix-now",
      message: `${owner} ${profileId} is referenced by saved ${provider} account order but has no effective credential.`,
      path,
      target: profileId,
      requirement: "missing_ordered_profile",
      fixHint: `Inspect available accounts with openclaw models auth list${params.target.agentId ? ` --agent ${quoteCliArg(params.target.agentId)}` : ""} --provider ${quoteCliArg(provider)}. Restore the missing credential or explicitly change the saved account order.`,
      docsUrl: "https://docs.openclaw.ai/concepts/oauth",
    });
  }
  for (const cooldown of await collectAuthProfileCooldowns(params.store)) {
    findings.push({
      checkId: AUTH_PROFILES_CHECK_ID,
      severity: "warning",
      category: "fix-now",
      message: `${owner} ${cooldown.profileId} is ${cooldown.kind} (${cooldown.remaining}).`,
      path,
      target: cooldown.profileId,
      fixHint: cooldown.hint,
      docsUrl: "https://docs.openclaw.ai/concepts/oauth",
    });
  }
  for (const issue of params.summary.profiles.filter(isAuthProfileHealthIssue)) {
    const refreshExpiry = await describeOAuthExpiry(
      issue,
      params.store,
      params.cfg,
      params.summary.now,
    );
    const remaining =
      issue.remainingMs !== undefined ? ` (${formatRemainingShort(issue.remainingMs)})` : "";
    const reason = issue.reasonCode ? ` [${issue.reasonCode}]` : "";
    findings.push({
      checkId: AUTH_PROFILES_CHECK_ID,
      severity: "warning",
      category: issue.status === "expiring" ? "recommended" : "fix-now",
      message: refreshExpiry
        ? `${owner} ${issue.profileId}: ${refreshExpiry.message}`
        : `${owner} ${issue.profileId} is ${issue.status}${reason}${remaining}.`,
      path,
      target: issue.profileId,
      ...(issue.reasonCode ? { requirement: issue.reasonCode } : {}),
      fixHint:
        refreshExpiry && !refreshExpiry.requiresSignIn
          ? "No sign-in needed for token expiry."
          : await resolveAuthIssueHint(issue, params.cfg, params.store),
      docsUrl: "https://docs.openclaw.ai/concepts/oauth",
    });
  }
  return findings;
}

/** Collects read-only structured findings for auth profile health. */
export async function collectAuthProfileHealthFindings(params: {
  cfg: OpenClawConfig;
  allowKeychainPrompt?: boolean;
}): Promise<readonly HealthFinding[]> {
  const targets = await listAuthProfileHealthTargets(params.cfg);
  const findings: HealthFinding[] = [];
  for (const target of targets) {
    const health = await loadAuthProfileHealth({
      cfg: params.cfg,
      target,
      allowKeychainPrompt: params.allowKeychainPrompt ?? false,
      readOnly: true,
    });
    findings.push(
      ...(await collectAuthProfileTargetFindings({
        ...params,
        ...health,
        target,
        labelStores: targets.length > 1,
      })),
    );
  }
  return [...findings, ...(await collectLegacyCodexProviderOverrideFindings(params.cfg))];
}

/** OAuth profiles {@link inspectAuthProfileHealth} offers to refresh. */
function listAuthProfileRefreshTargets(
  summary: Awaited<ReturnType<typeof loadAuthProfileHealth>>["summary"],
) {
  return summary.profiles
    .filter(isAuthProfileHealthIssue)
    .filter(
      (issue) =>
        issue.type === "oauth" &&
        (issue.expiringRefreshGrantAt === undefined ||
          (issue.expiresAt !== undefined &&
            issue.expiresAt < issue.expiringRefreshGrantAt &&
            issue.expiresAt - summary.now <= DEFAULT_OAUTH_REFRESH_MARGIN_MS)),
    );
}

/**
 * Read-only: whether the auth-profile diagnostics would write: the ambient-token notice
 * claim, or (with `inspectProfiles`) an OAuth refresh in {@link inspectAuthProfileHealth},
 * a network call that rewrites the auth store. It reads each store as the lint check does
 * and never refreshes.
 */
export async function checkAuthProfileRefreshPending(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  inspectProfiles: boolean;
}): Promise<DoctorMaintenancePending> {
  const env = params.env ?? process.env;
  // The notice reads Doctor's env; the profile inspection, like the repair, reads the
  // process env. Each decides only while every store it may read is held.
  const notice = await decideFromHeldAuthStores(params.cfg, env, async () =>
    // The once-per-state ambient-token notice records that it was shown.
    (await isCopilotAmbientTokenNoticePending(params.cfg, env)) ? "work" : "none",
  );
  if (notice !== "none" || !params.inspectProfiles) {
    return notice;
  }
  return decideFromHeldAuthStores(params.cfg, process.env, async () => {
    for (const target of await listAuthProfileHealthTargets(params.cfg)) {
      const { summary } = await loadAuthProfileHealth({
        cfg: params.cfg,
        target,
        allowKeychainPrompt: false,
        readOnly: true,
      });
      if (listAuthProfileRefreshTargets(summary).length > 0) {
        return "work";
      }
    }
    return "none";
  });
}

/** The state database, every agent's auth store, then the shared auth store, all held. */
async function decideFromHeldAuthStores(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  decide: () => Promise<DoctorMaintenancePending>,
): Promise<DoctorMaintenancePending> {
  const stores = [
    resolveOpenClawStateSqlitePath(env),
    ...listAgentIds(cfg).map((agentId) =>
      resolveAuthProfileDatabasePath(resolveAgentDir(cfg, agentId, env)),
    ),
  ];
  return decideDoctorPendingFromLiveStores(stores, async () => {
    // The shared store's location is known only after its ownership is read.
    await prepareSharedAuthStoreOwnership(env);
    return decideDoctorPendingFromLiveStores([resolveSharedAuthStorePath(env)], decide);
  });
}

/** Aggregate normal Doctor output; lint retains each store's location and finding. */
export async function inspectAuthProfileHealth(params: {
  cfg: OpenClawConfig;
  prompter: DoctorPrompter;
  allowKeychainPrompt: boolean;
}): Promise<readonly HealthFinding[]> {
  const targets = await listAuthProfileHealthTargets(params.cfg);
  const grouped = new Map<string, { finding: HealthFinding; stores: Set<string> }>();
  for (const target of targets) {
    const { cfg, prompter, allowKeychainPrompt } = params;
    let { store, summary } = await loadAuthProfileHealth({ cfg, target, allowKeychainPrompt });
    const refreshTargets = listAuthProfileRefreshTargets(summary);
    const refreshErrors = new Map<string, string>();
    const shouldRefresh =
      refreshTargets.length > 0 &&
      (await prompter.confirmAutoFix({
        message: "Refresh expiring OAuth tokens now? (static tokens need re-auth)",
        initialValue: true,
      }));
    if (shouldRefresh) {
      for (const profile of refreshTargets) {
        try {
          await resolveApiKeyForProfile({
            cfg,
            store,
            profileId: profile.profileId,
            agentDir: target.agentDir,
            forceRefresh: true,
          });
        } catch (error) {
          const message = formatErrorMessage(error);
          const profileId = profile.profileId;
          const profileProvider = profile.provider;
          const classified = classifyOAuthRefreshFailure(message);
          if (!classified) {
            refreshErrors.set(profileId, `OAuth refresh failed: ${message}`);
            continue;
          }
          const rawProvider = classified.provider ?? profileProvider;
          const provider = rawProvider
            ? (DOCTOR_REAUTH_PROVIDER_ALIASES[rawProvider] ?? rawProvider)
            : null;
          const command = buildOAuthRefreshFailureLoginCommand(provider, {
            profileId: provider === rawProvider ? profileId : undefined,
          });
          const commandMarkdown = formatInlineCodeSpan(command);
          refreshErrors.set(
            profileId,
            classified.reason
              ? `- ${profileId}: re-auth required [${formatOAuthRefreshFailureReason(classified.reason)}] — Run ${commandMarkdown}.`
              : `- ${profileId}: OAuth refresh failed — Try again; if this persists, run ${commandMarkdown}.`,
          );
        }
      }
      ({ store, summary } = await loadAuthProfileHealth({
        cfg,
        target,
        allowKeychainPrompt: false,
      }));
    }
    const findings = await collectAuthProfileTargetFindings({
      cfg,
      target,
      labelStores: false,
      store,
      summary,
    });
    for (const [index, finding] of findings.entries()) {
      const error = finding.target && refreshErrors.get(finding.target);
      if (error) {
        findings[index] = { ...finding, message: `${finding.message} ${error}` };
      }
    }
    for (const finding of findings) {
      const { path: _path, ...diagnostic } = finding;
      const key = JSON.stringify(diagnostic);
      const group = grouped.get(key);
      if (group) {
        group.stores.add(target.label);
      } else {
        grouped.set(key, { finding, stores: new Set([target.label]) });
      }
    }
  }
  const findings: HealthFinding[] = [];
  for (const { finding, stores } of [...grouped.values()].toSorted((left, right) =>
    left.finding.message.localeCompare(right.finding.message),
  )) {
    const { path, ...diagnostic } = finding;
    findings.push({
      ...diagnostic,
      ...(stores.size === 1 ? { path } : {}),
      message:
        stores.size === targets.length
          ? finding.message
          : `${finding.message} (stores: ${[...stores].toSorted().join(", ")})`,
    });
  }
  return findings;
}
