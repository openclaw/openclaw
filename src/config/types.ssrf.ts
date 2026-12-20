import type { z } from "zod";
import type {
  BrowserSsrFPolicyConfigSchema,
  SsrFPolicyConfigSchema,
} from "./zod-schema.core.js";

export type SsrFPolicyConfig = z.input<typeof SsrFPolicyConfigSchema>;
export type BrowserSsrFPolicyConfig = z.input<typeof BrowserSsrFPolicyConfigSchema>;
