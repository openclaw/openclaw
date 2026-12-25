import type {
  ProviderFailoverErrorContext,
  ProviderPlugin,
} from "openclaw/plugin-sdk/plugin-entry";

export const classifyQwenFailoverReason: NonNullable<ProviderPlugin["classifyFailoverReason"]> = (
  context: ProviderFailoverErrorContext,
) => {
  const codes = [context.code, context.errorType].map((code) => code?.trim().toLowerCase());
  if (
    ((context.status === 400 || context.status === 403) && codes.includes("arrearage")) ||
    (context.status === 403 && codes.includes("allocationquota.freetieronly"))
  ) {
    return "billing";
  }
  if (context.status !== 429) {
    return undefined;
  }
  if (codes.some((code) => code === "prepaidbilloverdue" || code === "postpaidbilloverdue")) {
    return "billing";
  }
  if (
    !codes.some((code) => code === "insufficient_quota" || code === "throttling.allocationquota")
  ) {
    return undefined;
  }
  if (/\bfree allocated quota exceeded\b/i.test(context.errorMessage)) {
    return "billing";
  }
  if (
    /\ballocated quota exceeded, please increase your quota limit\b/i.test(context.errorMessage) ||
    /\byou exceeded your current quota, please check your plan and billing details\b/i.test(
      context.errorMessage,
    )
  ) {
    return "rate_limit";
  }
  return undefined;
};
