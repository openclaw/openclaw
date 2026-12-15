import { z } from "zod";
import type { ConfigUiHint } from "../shared/config-ui-hints-types.js";

export const sensitive = z.registry<undefined, z.ZodType>();
export const configUiMetadata = z.registry<ConfigUiHint, z.ZodType>();
