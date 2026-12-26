import { isHttpsOrHttpLoopback } from "@openclaw/net-policy/url-protocol";
import { z } from "zod";
import { isValidPortalIngressDomain } from "./gateway-portal-ingress.js";

function isServiceUrl(value: string): boolean {
  const url = URL.parse(value);
  return url !== null && isHttpsOrHttpLoopback(url);
}

const ServiceUrlSchema = z
  .string()
  .trim()
  .refine(isServiceUrl, "must be an https URL (http only for localhost testbeds)");

export const GatewayOpenClawIdConfigSchema = z.strictObject({
  enabled: z.boolean().optional(),
  protocol: z.enum(["v1", "v2"]).optional(),
  issuerUrl: ServiceUrlSchema.optional(),
  clientId: z.string().trim().min(1).max(128).optional(),
  discoveryUrl: ServiceUrlSchema.optional(),
  relayUrl: ServiceUrlSchema.optional(),
  relayUrls: z.array(ServiceUrlSchema).min(1).optional(),
  loaderDomain: z
    .string()
    .trim()
    .refine(isValidPortalIngressDomain, "must be a bare DNS domain")
    .optional(),
  ownerDeviceInactivityDays: z.number().int().min(1).max(3650).optional(),
  memberDeviceInactivityDays: z.number().int().min(1).max(3650).optional(),
});
