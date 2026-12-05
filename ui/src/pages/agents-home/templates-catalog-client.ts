import type {
  TemplatesAddApplyResult,
  TemplateLifecyclePlanResult,
  TemplatePluginAcknowledgement,
  TemplateSkillAcknowledgement,
} from "@openclaw/gateway-protocol";
import { isTemplateNotFoundError } from "@openclaw/gateway-protocol/gateway-error-details";
import type {
  ClawHubTemplateCatalogDetail,
  ClawHubTemplateCatalogEntry,
  ClawHubTemplateCatalogPreview,
  ClawHubTemplateCatalogOverview,
} from "../../../../src/templates/clawhub-source.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";

export type TemplateCatalogEntry = ClawHubTemplateCatalogEntry;
export type TemplateCatalogDetail = ClawHubTemplateCatalogDetail;
export type TemplateCatalogIntegration = TemplateCatalogDetail["contents"]["integrations"][number];
export type TemplateCatalogSource = { packageName: string; version: string };

function isPublicEntry(entry: TemplateCatalogEntry): boolean {
  return entry.channel === "official" || entry.channel === "community";
}

export function isTemplateNotFoundFailure(error: unknown): boolean {
  return (
    isTemplateNotFoundError(error) ||
    (error instanceof Error && isTemplateNotFoundError(error.cause))
  );
}

export async function searchTemplates(
  client: GatewayBrowserClient,
  query: string,
  limit?: number,
  options: { category?: string; featured?: boolean } = {},
): Promise<TemplateCatalogEntry[]> {
  const trimmed = query.trim();
  const result = await client.request<{ entries: TemplateCatalogEntry[] }>(
    "templates.catalog.search",
    {
      ...(trimmed ? { query: trimmed } : {}),
      ...(limit ? { limit } : {}),
      ...(options.category ? { category: options.category } : {}),
      ...(options.featured ? { featured: true } : {}),
    },
  );
  return result.entries.filter(isPublicEntry);
}

// Inline icons and hover cards ask the same public catalog question. Scope both pending
// and recent reads to the accepted hello (reconnects replace it), not to message rows.
type ReferenceRead = { freshUntil: number; request: Promise<TemplateCatalogEntry | null> };
const referenceEntries = new WeakMap<
  NonNullable<ApplicationGatewaySnapshot["hello"]>,
  Map<string, ReferenceRead>
>();

export async function readTemplateReferenceEntry(
  snapshot: ApplicationGatewaySnapshot,
  packageName: string,
) {
  if (
    !snapshot.client ||
    !snapshot.hello ||
    !canCallGatewayMethod(snapshot, "templates.catalog.search", "operator.read")
  ) {
    return null;
  }
  let cache = referenceEntries.get(snapshot.hello);
  if (!cache) {
    cache = new Map();
    referenceEntries.set(snapshot.hello, cache);
  }
  const previous = cache.get(packageName);
  if (previous && previous.freshUntil > Date.now()) {
    return previous.request;
  }
  const request = searchTemplates(snapshot.client, packageName, 100).then(
    (entries) => entries.find((entry) => entry.packageName === packageName) ?? null,
  );
  cache.delete(packageName);
  if (cache.size >= 64) {
    cache.delete(cache.keys().next().value!);
  }
  cache.set(packageName, { freshUntil: Date.now() + 60_000, request });
  return request;
}

export async function readTemplatesOverview(
  client: GatewayBrowserClient,
  limit: number,
): Promise<ClawHubTemplateCatalogOverview | undefined> {
  const result = await client.request<{ overview?: ClawHubTemplateCatalogOverview }>(
    "templates.catalog.search",
    { overview: true, limit, includeCategoryEntries: true },
  );
  return result.overview
    ? {
        featured: result.overview.featured.filter(isPublicEntry),
        sections: result.overview.sections.map((section) => ({
          category: section.category,
          entries: section.entries.filter(isPublicEntry),
          additionalEntries: section.additionalEntries?.filter(isPublicEntry),
        })),
      }
    : undefined;
}

export async function readTemplateDetail(
  client: GatewayBrowserClient,
  source: { packageName: string; version?: string },
): Promise<TemplateCatalogDetail> {
  const result = await client.request<{ detail: TemplateCatalogDetail }>(
    "templates.catalog.detail",
    source,
  );
  const detail = result.detail;
  if (
    !isPublicEntry(detail) ||
    detail.packageName !== source.packageName ||
    (source.version !== undefined && detail.version !== source.version) ||
    !detail.agentId ||
    !detail.contents ||
    !Array.isArray(detail.contents.instructions) ||
    !Array.isArray(detail.contents.skills) ||
    !Array.isArray(detail.contents.integrations) ||
    !Array.isArray(detail.contents.automations)
  ) {
    throw new Error("ClawHub did not return the contents of this Template release.");
  }
  return detail;
}

export async function readTemplatePreview(
  client: GatewayBrowserClient,
  source: TemplateCatalogSource,
  request: Pick<ClawHubTemplateCatalogPreview, "kind" | "name">,
): Promise<ClawHubTemplateCatalogPreview> {
  const result = await client.request<{ preview: ClawHubTemplateCatalogPreview }>(
    "templates.catalog.preview",
    { ...source, ...request },
  );
  return result.preview;
}

/**
 * Chat-based Add: the Gateway creates the agent without a reviewed plan and the
 * agent's own conversation continues setup. `agentId` is the id this client
 * wants; the result names the unused id the Gateway chose. An error response
 * means no agent or chat was kept.
 */
export async function applyTemplateAdd(
  client: GatewayBrowserClient,
  source: TemplateCatalogSource,
  options: {
    agentId: string;
    resume?: true;
    acknowledgeClawHubRisk?: boolean;
    onSent?: (requestId: string) => void;
  },
): Promise<TemplatesAddApplyResult> {
  return await client.request<TemplatesAddApplyResult>(
    "templates.add.apply",
    {
      mode: "chat",
      source,
      agentId: options.agentId,
      ...(options.resume ? { resume: true } : {}),
      ...(options.acknowledgeClawHubRisk ? { acknowledgeClawHubRisk: true } : {}),
    },
    { onSent: options.onSent },
  );
}

export type TemplateUploadSource = { kind: "upload"; archiveBase64: string };
export type TemplateAddReviewPlan = TemplateLifecyclePlanResult & {
  reviewFiles: NonNullable<TemplateLifecyclePlanResult["reviewFiles"]>;
};

export async function readTemplateAddReviewPlan(
  client: GatewayBrowserClient,
  source: TemplateUploadSource,
): Promise<TemplateAddReviewPlan> {
  const plan = await client.request<TemplateLifecyclePlanResult>("templates.add.plan", { source });
  if (plan.operation !== "add" || !plan.planIntegrity || !Array.isArray(plan.reviewFiles)) {
    throw new Error("Gateway did not return a valid Add review.");
  }
  return { ...plan, reviewFiles: plan.reviewFiles };
}

/** Local archives always apply the exact reviewed plan, never chat-based Add. */
export async function applyTemplateUpload(
  client: GatewayBrowserClient,
  source: TemplateUploadSource,
  plan: TemplateAddReviewPlan,
): Promise<TemplatesAddApplyResult> {
  return await client.request<TemplatesAddApplyResult>("templates.add.apply", {
    source,
    planIntegrity: plan.planIntegrity,
    ...(plan.riskAcknowledgementRequired ? { acknowledgeClawHubRisk: true } : {}),
    acknowledgeCapabilities: plan.pluginReviews
      .filter((review) => review.ownerAction === "install")
      .map((review): TemplatePluginAcknowledgement => ({
        actionId: review.actionId,
        pluginId: review.pluginId,
        reviewToken: review.reviewToken,
        capabilityGrants: review.capabilityGrants,
        capabilityGrantsByPluginId: review.capabilityGrantsByPluginId,
        acknowledgeRiskWarning: review.riskWarning ? true : undefined,
      })),
    acknowledgeSkillWarnings: plan.skillReviews.map((review): TemplateSkillAcknowledgement =>
      "path" in review
        ? {
            actionId: review.actionId,
            source: "bundled",
            path: review.path,
            digest: review.digest,
            reviewToken: review.reviewToken,
            acknowledgeRiskWarning: true,
          }
        : {
            actionId: review.actionId,
            source: "clawhub",
            ref: review.ref,
            reviewToken: review.reviewToken,
            acknowledgeRiskWarning: true,
          },
    ),
  });
}
