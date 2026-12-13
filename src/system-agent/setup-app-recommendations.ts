import { extractBalancedJsonPrefix, safeParseJson } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import pLimit from "p-limit";
import { z } from "zod";
import { searchClawHubSkills } from "../infra/clawhub-skills.js";
import type { InstalledApp, InstalledAppsResult } from "../infra/installed-apps.js";
import {
  getOfficialExternalPluginCatalogManifest,
  listOfficialExternalChannelCatalogEntries,
  listOfficialExternalPluginCatalogEntries,
  listOfficialExternalProviderCatalogEntries,
  resolveOfficialExternalPluginId,
  resolveOfficialExternalPluginLabel,
  type OfficialExternalPluginCatalogEntry,
} from "../plugins/official-external-plugin-catalog.js";
import type { RuntimeEnv } from "../runtime.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import type { OnboardingRecommendationMatch } from "../state/onboarding-recommendations.js";
import { completeSetupInference } from "./setup-inference.js";

const CLAWHUB_SEARCH_CONCURRENCY = 4;
const CLAWHUB_SEARCH_LIMIT = 3;
const CLAWHUB_SEARCH_TIMEOUT_MS = 5_000;
// Overall budget for the ClawHub phase: with per-request timeouts an
// unreachable host would otherwise stall onboarding ~(apps/4)*5s. Apps past
// the deadline keep their official-catalog candidates and skip hub search.
const CLAWHUB_SEARCH_TOTAL_BUDGET_MS = 20_000;
const CANDIDATE_SOURCE_ORDER: Record<SetupAppCandidateSource, number> = {
  "official-plugin": 0,
  "official-channel": 1,
  "official-provider": 2,
  "clawhub-skill": 3,
};

type SetupAppInventoryItem = Pick<InstalledApp, "label" | "bundleId">;
type SetupAppCandidate = Omit<OnboardingRecommendationMatch["candidate"], "downloads">;
type SetupAppCandidateSource = SetupAppCandidate["source"];

type SetupAppCandidateGroup = {
  app: SetupAppInventoryItem;
  candidates: SetupAppCandidate[];
};

export type SetupAppRecommendationMatch = OnboardingRecommendationMatch;

/** Describes the long-running recommendation scan phase visible to callers. */
export type SetupAppScanPhase =
  | { kind: "candidates"; appCount: number; sampleLabels: string[] }
  | { kind: "matching"; appCount: number };

export type SetupAppRecommendationsResult = Awaited<ReturnType<typeof getSetupAppRecommendations>>;

// Tolerant on purpose: models add extra keys and overlong reasons; a strict
// schema here would turn one sloppy field into a feature-wide "model-failed".
const MatcherOutputSchema = z.object({
  matches: z.array(
    z.object({
      appLabel: z.string().trim().min(1),
      candidateId: z.string().trim().min(1),
      tier: z.enum(["recommended", "optional"]),
      reason: z
        .string()
        .trim()
        .min(1)
        .transform((value) => (value.length > 120 ? `${truncateUtf16Safe(value, 119)}…` : value)),
    }),
  ),
});

function compareInventory(left: SetupAppInventoryItem, right: SetupAppInventoryItem): number {
  return (
    left.label.localeCompare(right.label, "en", { sensitivity: "base" }) ||
    (left.bundleId ?? "").localeCompare(right.bundleId ?? "")
  );
}

function normalizeInventory(apps: readonly SetupAppInventoryItem[]): SetupAppInventoryItem[] {
  const byLabel = new Map<string, SetupAppInventoryItem>();
  for (const app of apps.toSorted(compareInventory)) {
    const label = app.label.trim();
    if (!label) {
      continue;
    }
    const bundleId = app.bundleId?.trim();
    const key = label.toLocaleLowerCase("en-US");
    const existing = byLabel.get(key);
    if (!existing || (!existing.bundleId && bundleId)) {
      byLabel.set(key, { label, ...(bundleId ? { bundleId } : {}) });
    }
  }
  return [...byLabel.values()].toSorted(compareInventory);
}

function inventoryTokens(label: string): string[] {
  return label
    .toLocaleLowerCase("en-US")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3)
    .toSorted();
}

function entrySearchText(entry: OfficialExternalPluginCatalogEntry): string {
  const manifest = getOfficialExternalPluginCatalogManifest(entry);
  return [
    entry.id,
    entry.name,
    entry.title,
    entry.description,
    manifest?.plugin?.id,
    manifest?.plugin?.label,
    manifest?.channel?.id,
    manifest?.channel?.label,
    ...(manifest?.providers ?? []).flatMap((provider) =>
      [provider.id, provider.name].concat(provider.aliases ?? []),
    ),
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ")
    .toLocaleLowerCase("en-US");
}

function entryMatch(
  entry: OfficialExternalPluginCatalogEntry,
  appTokens: string[],
): "whole" | "partial" | undefined {
  const searchText = entrySearchText(entry);
  const entryTokens = inventoryTokens(searchText);
  if (appTokens.some((token) => entryTokens.includes(token))) {
    return "whole";
  }
  if (
    appTokens.some(
      (token) => searchText.includes(token) || entryTokens.some((name) => token.includes(name)),
    )
  ) {
    return "partial";
  }
  return undefined;
}

function officialCandidate(
  entry: OfficialExternalPluginCatalogEntry,
  source: Exclude<SetupAppCandidateSource, "clawhub-skill">,
): SetupAppCandidate | null {
  const id = resolveOfficialExternalPluginId(entry);
  if (!id) {
    return null;
  }
  return {
    id,
    displayName: resolveOfficialExternalPluginLabel(entry),
    summary: entry.description?.trim() || "Official OpenClaw plugin",
    source,
  };
}

function compareCandidates(left: SetupAppCandidate, right: SetupAppCandidate): number {
  return (
    CANDIDATE_SOURCE_ORDER[left.source] - CANDIDATE_SOURCE_ORDER[right.source] ||
    left.displayName.localeCompare(right.displayName, "en", { sensitivity: "base" }) ||
    left.id.localeCompare(right.id)
  );
}

function dedupeCandidates(candidates: SetupAppCandidate[]): SetupAppCandidate[] {
  return dedupeByKey(candidates.toSorted(compareCandidates), (candidate) =>
    candidate.id.toLocaleLowerCase("en-US"),
  );
}

async function gatherSetupAppCandidates(
  apps: SetupAppInventoryItem[],
): Promise<SetupAppCandidateGroup[]> {
  const channels = listOfficialExternalChannelCatalogEntries();
  const providers = listOfficialExternalProviderCatalogEntries();
  const allEntries = listOfficialExternalPluginCatalogEntries();
  // Catalog entries are package manifests without a stable top-level `id`;
  // key everything by the resolved plugin id or the map collapses to one
  // undefined-keyed entry and no official candidate is ever produced.
  const entryKey = (entry: OfficialExternalPluginCatalogEntry): string | undefined =>
    resolveOfficialExternalPluginId(entry) ?? entry.name;
  const channelIds = new Set(channels.map(entryKey));
  const providerIds = new Set(providers.map(entryKey));
  const entriesById = new Map(
    [...allEntries, ...channels, ...providers].flatMap((entry) => {
      const key = entryKey(entry);
      return key ? ([[key, entry]] as const) : [];
    }),
  );
  const officialEntries = [...entriesById.entries()].map(([key, entry]) => ({
    entry,
    source: channelIds.has(key)
      ? ("official-channel" as const)
      : providerIds.has(key)
        ? ("official-provider" as const)
        : ("official-plugin" as const),
  }));
  const searchLimit = pLimit(CLAWHUB_SEARCH_CONCURRENCY);
  const searchDeadline = monotonicNow() + CLAWHUB_SEARCH_TOTAL_BUDGET_MS;

  return await Promise.all(
    apps.map(async (app): Promise<SetupAppCandidateGroup> => {
      const tokens = inventoryTokens(app.label);
      const whole: SetupAppCandidate[] = [];
      const partial: SetupAppCandidate[] = [];
      for (const { entry, source } of officialEntries) {
        const match = entryMatch(entry, tokens);
        const candidate = match && officialCandidate(entry, source);
        if (candidate) {
          (match === "whole" ? whole : partial).push(candidate);
        }
      }
      // Only a whole app name establishes identity. An incidental shared word
      // must not hide a renamed app from the matcher.
      const appName = app.label.toLocaleLowerCase("en-US");
      const hasExactName = whole.some(
        ({ id, displayName }) =>
          id.toLocaleLowerCase("en-US") === appName ||
          displayName.toLocaleLowerCase("en-US") === appName,
      );
      const official = hasExactName ? whole : [...whole, ...partial];
      const skills = await searchLimit(async () => {
        if (monotonicNow() >= searchDeadline) {
          return [];
        }
        try {
          const results = await searchClawHubSkills({
            query: app.label.normalize("NFKC").trim(),
            limit: CLAWHUB_SEARCH_LIMIT,
            timeoutMs: CLAWHUB_SEARCH_TIMEOUT_MS,
          });
          return results.slice(0, CLAWHUB_SEARCH_LIMIT).flatMap((result): SetupAppCandidate[] => {
            const ownerHandle = normalizeOptionalString(result.ownerHandle);
            return ownerHandle
              ? [
                  {
                    id: `@${ownerHandle}/${result.slug}`,
                    displayName: result.displayName,
                    summary: result.summary?.trim() || "ClawHub skill",
                    source: "clawhub-skill",
                  },
                ]
              : [];
          });
        } catch {
          return [];
        }
      });
      return { app, candidates: dedupeCandidates([...official, ...skills]) };
    }),
  );
}

// Models routinely wrap JSON in markdown fences or prose despite "JSON only"
// instructions; parse the first complete object instead of the raw text.
function parseMatcherJson(text: string): unknown {
  const json = extractBalancedJsonPrefix(text, { openers: ["{"] })?.json;
  return json ? (safeParseJson(json) ?? null) : null;
}

function buildMatcherPrompt(groups: SetupAppCandidateGroup[]): string {
  return [
    "Match installed applications to genuinely related OpenClaw plugins or skills.",
    "Reject coincidental substring, brand, or name overlaps.",
    "Use tier recommended for messaging-channel integrations; otherwise choose recommended or optional by usefulness.",
    "Give a reason of at most 12 words.",
    'Return strict JSON only: {"matches":[{"appLabel":"...","candidateId":"...","tier":"recommended|optional","reason":"..."}]}.',
    JSON.stringify(groups),
  ].join("\n");
}

export async function getSetupAppRecommendations(params: {
  inventorySource: () => Promise<InstalledAppsResult | SetupAppInventoryItem[]>;
  runtime: RuntimeEnv;
  onPhase?: (phase: SetupAppScanPhase) => void;
}) {
  const inventory = await params.inventorySource();
  if (!Array.isArray(inventory) && inventory.status === "unsupported") {
    return { status: "skipped" as const, reason: "unsupported" as const };
  }
  const apps = normalizeInventory(Array.isArray(inventory) ? inventory : inventory.apps);
  if (apps.length === 0) {
    return { status: "skipped" as const, reason: "no-apps" as const };
  }
  params.onPhase?.({
    kind: "candidates",
    appCount: apps.length,
    sampleLabels: apps.slice(0, 3).map((app) => app.label),
  });
  const groups = await gatherSetupAppCandidates(apps);
  if (groups.every((group) => group.candidates.length === 0)) {
    return { status: "skipped" as const, reason: "no-candidates" as const };
  }
  let completion: Awaited<ReturnType<typeof completeSetupInference>>;
  try {
    params.onPhase?.({ kind: "matching", appCount: apps.length });
    completion = await completeSetupInference({
      prompt: buildMatcherPrompt(groups),
      runtime: params.runtime,
    });
  } catch {
    return { status: "skipped" as const, reason: "model-failed" as const };
  }
  if (!completion.ok) {
    return { status: "skipped" as const, reason: "model-failed" as const };
  }
  const parsed = MatcherOutputSchema.safeParse(parseMatcherJson(completion.text));
  if (!parsed.success) {
    return { status: "skipped" as const, reason: "model-failed" as const };
  }
  // Case-insensitive lookups: models normalize label/id casing in their output.
  const matches = parsed.data.matches.flatMap((match): SetupAppRecommendationMatch[] => {
    const appKey = match.appLabel.toLocaleLowerCase("en-US");
    const candidateKey = match.candidateId.toLocaleLowerCase("en-US");
    const group = groups.find(
      (candidate) => candidate.app.label.toLocaleLowerCase("en-US") === appKey,
    );
    const candidate = group?.candidates.find(
      (entry) => entry.id.toLocaleLowerCase("en-US") === candidateKey,
    );
    return candidate ? [{ ...match, appLabel: group?.app.label ?? match.appLabel, candidate }] : [];
  });
  if (matches.length === 0) {
    return { status: "skipped" as const, reason: "no-matches" as const };
  }
  return {
    status: "ok" as const,
    apps,
    groups,
    matches: matches.toSorted(
      (left, right) =>
        (left.tier === right.tier ? 0 : left.tier === "recommended" ? -1 : 1) ||
        left.candidate.displayName.localeCompare(right.candidate.displayName, "en", {
          sensitivity: "base",
        }) ||
        left.appLabel.localeCompare(right.appLabel, "en", { sensitivity: "base" }),
    ),
  };
}
