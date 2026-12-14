import type { z } from "zod";
import type { PluginAcceptedDeclaredSurface, PluginInstallRecord } from "./zod-schema.installs.js";
import type { OpenClawSchemaShape } from "./zod-schema.root-shape.js";
export type { PluginAcceptedDeclaredSurface, PluginInstallRecord };

type PluginsSchemaInput = NonNullable<z.input<typeof OpenClawSchemaShape.plugins>>;

export type PluginEntryConfig = NonNullable<PluginsSchemaInput["entries"]>[string];

export type PluginSlotsConfig = NonNullable<PluginsSchemaInput["slots"]>;

export type PluginsConfig = PluginsSchemaInput & {
  installs?: Record<string, PluginInstallRecord>;
};
