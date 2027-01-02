import { resolveAgentOperationAgentId } from "../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir, resolveConfiguredAgentId } from "../agents/agent-scope.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import {
  createOnboardingRecommendationsStore,
  type OnboardingRecommendationsStore,
  type OnboardingRecommendationsRecord,
} from "../state/onboarding-recommendations.js";

const SAFE_INSTALL_ID_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu;

type BootstrapRecommendation = {
  id: string;
  source: "official-plugin" | "clawhub-skill";
  tier: "recommended" | "optional";
};

async function createDefaultOnboardingRecommendationsStore(
  requestedAgentId?: string,
): Promise<OnboardingRecommendationsStore> {
  const requested = requestedAgentId?.trim();
  if (requestedAgentId !== undefined && !requested) {
    throwExpectedCliError("--agent must not be blank");
  }
  const cfg = await captureRuntimeConfigAsyncReader()();
  const agentId = requested
    ? resolveConfiguredAgentId(cfg, requested)
    : resolveAgentOperationAgentId(cfg, undefined, {
        surface: "onboarding recommendations",
        hint: "Pass --agent <id> or set agents.defaults.systemAgent.agentId.",
      });
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  return createOnboardingRecommendationsStore({ workspaceDir });
}

function isLegacyBareClawHubId(match: OnboardingRecommendationsRecord["matches"][number]): boolean {
  return (
    match.candidate.source === "clawhub-skill" &&
    SAFE_INSTALL_ID_RE.test(match.candidate.id) &&
    !match.candidate.id.startsWith("@")
  );
}

function bootstrapRecommendations(
  record: OnboardingRecommendationsRecord | null,
): BootstrapRecommendation[] {
  if (record?.acceptedAt != null) {
    return [];
  }
  const byInstall = new Map<string, BootstrapRecommendation>();
  for (const match of record?.matches ?? []) {
    const id = match.candidate.id;
    if (
      !SAFE_INSTALL_ID_RE.test(id) ||
      (match.candidate.source === "clawhub-skill" && !id.startsWith("@"))
    ) {
      continue;
    }
    const source = match.candidate.source === "clawhub-skill" ? "clawhub-skill" : "official-plugin";
    const key = `${source}:${id.toLocaleLowerCase("en-US")}`;
    const existing = byInstall.get(key);
    if (!existing || (existing.tier === "optional" && match.tier === "recommended")) {
      byInstall.set(key, { id, source, tier: match.tier });
    }
  }
  return [...byInstall.values()];
}

export async function loadPendingRecommendationOffer(agent: string) {
  const store = await createDefaultOnboardingRecommendationsStore(agent);
  const record = await store.read();
  if (!record || record.acceptedAt != null || record.matches.some(isLegacyBareClawHubId)) {
    return null;
  }
  return {
    matches: bootstrapRecommendations(record),
    hash: sha256Hex(JSON.stringify(record)),
    acknowledge: () => store.acknowledge({ expected: record }),
  };
}

export async function onboardRecommendationsCommand(
  opts: {
    agent?: string;
    json?: boolean;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  const store = await createDefaultOnboardingRecommendationsStore(opts.agent);
  const stored = await store.read();
  const hasLegacyClawHubId = stored?.matches.some(isLegacyBareClawHubId);
  if (hasLegacyClawHubId && stored && stored.acceptedAt == null) {
    const cleared = await store.clearPending({
      expected: stored,
    });
    if (!cleared) {
      runtime.error("Stored recommendations changed; read them again.");
      runtime.exit(1);
      return;
    }
  }
  const record = hasLegacyClawHubId ? null : stored;
  const matches = bootstrapRecommendations(record);
  if (opts.json) {
    writeRuntimeJson(runtime, matches);
    return;
  }
  if (matches.length === 0) {
    runtime.log("No stored onboarding recommendations.");
    return;
  }
  runtime.log(
    matches
      .map((match) => {
        const source = match.source === "clawhub-skill" ? "ClawHub skill" : "official plugin";
        return `- ${match.id} [${source}; ${match.tier}]`;
      })
      .join("\n"),
  );
}

export async function acknowledgeOnboardRecommendationsCommand(
  opts: {
    agent?: string;
    retry?: readonly string[];
  },
  runtime: RuntimeEnv,
): Promise<void> {
  const store = await createDefaultOnboardingRecommendationsStore(opts.agent);
  const retryIds = [...new Set(opts.retry ?? [])];
  if (retryIds.length > 0) {
    const record = await store.read();
    if (!record || record.acceptedAt != null) {
      runtime.error("No pending onboarding recommendations to retry.");
      runtime.exit(1);
      return;
    }
    const pending = bootstrapRecommendations(record);
    const pendingIds = new Set(pending.map((match) => match.id));
    const unknownIds = retryIds.filter((id) => !pendingIds.has(id));
    if (unknownIds.length > 0) {
      runtime.error(`Unknown pending recommendation id: ${unknownIds.join(", ")}`);
      runtime.exit(1);
      return;
    }
    const retryIdSet = new Set(retryIds);
    const retryMatches = record.matches.filter((match) => retryIdSet.has(match.candidate.id));
    const updated = await store.updatePending({
      matches: retryMatches,
      expected: record,
    });
    if (!updated) {
      runtime.error("Stored recommendations changed; read them again before recording retries.");
      runtime.exit(1);
      return;
    }
    runtime.log(`Onboarding recommendations updated; ${retryIds.length} left pending for retry.`);
    return;
  }
  const record = await store.acknowledge();
  runtime.log(record ? "Onboarding recommendations acknowledged." : "No stored recommendations.");
}

export async function refreshOnboardRecommendationsCommand(
  opts: {
    agent?: string;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  const store = await createDefaultOnboardingRecommendationsStore(opts.agent);
  const cleared = await store.clear();
  runtime.log(
    cleared
      ? "Onboarding recommendations cleared. The next onboarding run will rescan."
      : "No stored recommendations.",
  );
}
