import type { z } from "zod";
import type { ModelsConfigSchema } from "./zod-schema.core.js";

type ModelProvidersInput = NonNullable<
  NonNullable<z.input<typeof ModelsConfigSchema>>["providers"]
>;

export type ConfiguredModelProviderRequest = NonNullable<ModelProvidersInput[string]["request"]>;

export type ConfiguredProviderRequest = Omit<ConfiguredModelProviderRequest, "allowPrivateNetwork">;
