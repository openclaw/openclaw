import type { ClawHubRecommendation } from "../../../../../src/shared/clawhub-recommendations.js";
import type { PluginDependency } from "../../../lib/plugins/dependencies.ts";
import type { PluginInstallRequest, PluginsInspectResult } from "../../../lib/plugins/index.ts";

export type CardPresentation = Pick<
  ClawHubRecommendation,
  "id" | "kind" | "name" | "description" | "iconUrl"
> & {
  registry?: string;
  pluginId?: string;
  author?: string;
  official: boolean;
  inspection?: PluginsInspectResult;
};
export type CardStatus = CardPresentation & {
  installed: boolean;
  canInstall: boolean;
  preview?: true;
  install?: PluginInstallRequest;
  restricted: boolean;
  disabled: boolean;
  connection?: "connected" | "sign-in";
  dependencies?: PluginDependency[];
  packageName?: string;
  selectedVersion?: string;
};
