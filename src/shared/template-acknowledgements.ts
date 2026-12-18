import type {
  TemplateLifecyclePlanResult,
  TemplatePluginAcknowledgement,
  TemplateSkillAcknowledgement,
} from "../../packages/gateway-protocol/src/schema/templates.js";

export function buildTemplatePluginAcknowledgement(
  review: TemplateLifecyclePlanResult["pluginReviews"][number],
): TemplatePluginAcknowledgement {
  return {
    actionId: review.actionId,
    pluginId: review.pluginId,
    reviewToken: review.reviewToken,
    capabilityGrants: review.capabilityGrants,
    capabilityGrantsByPluginId: review.capabilityGrantsByPluginId,
    ...(review.riskWarning ? { acknowledgeRiskWarning: true } : {}),
  };
}

export function buildTemplateSkillAcknowledgements(
  skillReviews: readonly TemplateLifecyclePlanResult["skillReviews"][number][],
): TemplateSkillAcknowledgement[] {
  return skillReviews.map((review): TemplateSkillAcknowledgement =>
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
  );
}
